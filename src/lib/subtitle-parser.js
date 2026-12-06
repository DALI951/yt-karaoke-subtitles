(function (root, factory) {
  const exported = factory();
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = exported;
  } else {
    root.YTKT = root.YTKT || {};
    root.YTKT.subtitleParser = exported;
  }
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  const INVISIBLE_RE = /[\u200B\u200C\u200D\u2060\uFEFF]/g;

  function intColorToHex(colorInt) {
    if (typeof colorInt !== 'number' || !Number.isFinite(colorInt)) {
      return '#ffffff';
    }
    return '#' + (colorInt & 0xffffff).toString(16).padStart(6, '0');
  }

  function hexLuminance(hex) {
    if (!hex || typeof hex !== 'string' || !hex.startsWith('#') || hex.length !== 7) {
      return 0;
    }
    const r = parseInt(hex.slice(1, 3), 16) / 255;
    const g = parseInt(hex.slice(3, 5), 16) / 255;
    const b = parseInt(hex.slice(5, 7), 16) / 255;
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  }

  function cleanSegmentText(raw) {
    if (typeof raw !== 'string') return '';
    return raw.replace(/\r\n/g, '\n').replace(/\r/g, '\n').replace(INVISIBLE_RE, '');
  }

  function normalizeCueText(text) {
    if (typeof text !== 'string') return '';
    return text
      .replace(INVISIBLE_RE, '')
      .split('\n')
      .map((line) => line.replace(/[ \t\u00A0]+/g, ' ').trim())
      .filter((line) => line.length > 0)
      .join('\n')
      .trim();
  }

  function canonicalKey(text) {
    if (typeof text !== 'string') return '';
    return text.toLowerCase().replace(/\s+/g, ' ').trim();
  }

  /**
   * Resolves visible runs (color + opacity) and inline tOffsetMs beats from a single json3 event.
   * Handles:
   * - 2-color sweep karaoke (`[LIT, UNLIT]`)
   * - 3-run spotlight karaoke (`[UNLIT, LIT, UNLIT]`)
   * - 3+ color smooth gradient `\kf` karaoke (`[LIT, TRANSITION..., UNLIT]`)
   * - Opacity-sweep karaoke (bright leading words -> dim trailing words)
   * - Transparent YTSubConverter spacers (`fo <= 5`)
   * - Fade-in / fade-out opacity tracking (`avgOpacity`)
   * - Inline `tOffsetMs` offsets (manual & YouTube ASR)
   */
  function extractEventRuns(event, pens) {
    const segs = Array.isArray(event.segs) ? event.segs : [];
    const visibleSegs = [];

    for (const seg of segs) {
      if (!seg || typeof seg.utf8 !== 'string') continue;
      const pen = typeof seg.pPenId === 'number' && pens[seg.pPenId] ? pens[seg.pPenId] : null;

      // Skip zero-opacity spacer segments used by YTSubConverter/SRV3
      const opacity = pen && typeof pen.fo === 'number' ? pen.fo : 255;
      if (opacity <= 5) continue;

      const cleaned = cleanSegmentText(seg.utf8);
      if (!cleaned) continue;

      const color = pen && typeof pen.fc === 'number' ? intColorToHex(pen.fc) : '#ffffff';
      const edgeColor = pen && typeof pen.ec === 'number' ? intColorToHex(pen.ec) : null;
      const tOffsetMs = typeof seg.tOffsetMs === 'number' ? seg.tOffsetMs : null;

      visibleSegs.push({
        text: cleaned,
        color,
        opacity,
        edgeColor,
        tOffsetMs,
      });
    }

    if (visibleSegs.length === 0) return null;

    const rawFull = visibleSegs.map((s) => s.text).join('');
    const text = normalizeCueText(rawFull);
    if (!text) return null;

    const runs = [];
    const opacityRuns = [];
    let charPos = 0;
    let hasInlineOffsets = false;
    const inlineOffsets = [];
    let weightedOpacitySum = 0;

    for (const s of visibleSegs) {
      const compact = s.text.replace(/[ \t\u00A0]+/g, ' ');
      const trimmedLen = compact.trim().length;
      if (trimmedLen === 0) continue;

      if (s.tOffsetMs !== null && s.tOffsetMs > 0) {
        hasInlineOffsets = true;
      }
      inlineOffsets.push({
        tOffsetMs: s.tOffsetMs !== null ? s.tOffsetMs : 0,
        charStart: charPos,
        charLen: trimmedLen,
      });

      weightedOpacitySum += s.opacity * trimmedLen;

      const lastRun = runs[runs.length - 1];
      if (lastRun && lastRun.color === s.color) {
        lastRun.charEnd += trimmedLen;
        lastRun.text += compact;
      } else {
        runs.push({
          color: s.color,
          edgeColor: s.edgeColor,
          opacity: s.opacity,
          charStart: charPos,
          charEnd: charPos + trimmedLen,
          text: compact,
        });
      }

      const lastOp = opacityRuns[opacityRuns.length - 1];
      if (lastOp && Math.abs(lastOp.opacity - s.opacity) <= 12) {
        lastOp.charEnd += trimmedLen;
      } else {
        opacityRuns.push({
          opacity: s.opacity,
          charStart: charPos,
          charEnd: charPos + trimmedLen,
        });
      }

      charPos += trimmedLen;
    }

    if (charPos === 0) return null;

    const distinctColors = Array.from(new Set(runs.map((r) => r.color)));
    const avgOpacity = weightedOpacitySum / charPos;
    const avgLuminance =
      runs.reduce((acc, r) => acc + hexLuminance(r.color) * (r.charEnd - r.charStart), 0) /
      charPos;

    let splitInfo = null;
    if (runs.length === 2 && runs[0].color !== runs[1].color) {
      splitInfo = {
        mode: 'sweep',
        litColor: runs[0].color,
        unlitColor: runs[1].color,
        litChars: runs[0].charEnd,
        totalChars: charPos,
      };
    } else if (
      runs.length === 3 &&
      runs[0].color === runs[2].color &&
      runs[1].color !== runs[0].color
    ) {
      splitInfo = {
        mode: 'spotlight',
        litColor: runs[1].color,
        unlitColor: runs[0].color,
        litChars: runs[1].charEnd,
        totalChars: charPos,
      };
    } else if (runs.length >= 3 && runs[0].color !== runs[runs.length - 1].color) {
      // Handles both multi-line 2-color sweep AND smooth `\kf` 3+ color transition gradients
      // e.g. [#f9c47d (lit), #fbd7a6 (transition), #fefefe (unlit)]!
      const firstColor = runs[0].color;
      const lastColor = runs[runs.length - 1].color;
      let leadEnd = runs[0].charEnd;
      for (let i = 1; i < runs.length; i++) {
        if (runs[i].color === firstColor) leadEnd = runs[i].charEnd;
        else break;
      }
      let trailStart = runs[runs.length - 1].charStart;
      for (let i = runs.length - 2; i >= 0; i--) {
        if (runs[i].color === lastColor) trailStart = runs[i].charStart;
        else break;
      }
      const litChars =
        trailStart > leadEnd ? leadEnd + (trailStart - leadEnd) * 0.5 : leadEnd;
      splitInfo = {
        mode: 'sweep',
        litColor: firstColor,
        unlitColor: lastColor,
        litChars,
        totalChars: charPos,
      };
    } else if (
      distinctColors.length === 1 &&
      opacityRuns.length >= 2 &&
      opacityRuns[0].opacity >= 205 &&
      opacityRuns[0].opacity - opacityRuns[opacityRuns.length - 1].opacity >= 45
    ) {
      // Opacity-based karaoke (same color, bright spoken prefix -> dim upcoming suffix)
      splitInfo = {
        mode: 'opacity-sweep',
        litColor: null,
        unlitColor: null,
        litChars: opacityRuns[0].charEnd,
        totalChars: charPos,
      };
    }

    const startMs = typeof event.tStartMs === 'number' ? event.tStartMs : 0;
    const durationMs = typeof event.dDurationMs === 'number' ? event.dDurationMs : 0;

    return {
      text,
      canonKey: canonicalKey(text),
      startMs,
      durationMs,
      endMs: startMs + durationMs,
      runs,
      distinctColors,
      singleColor: distinctColors.length === 1 ? distinctColors[0] : null,
      edgeColor: runs.find((r) => r.edgeColor)?.edgeColor || null,
      avgOpacity,
      avgLuminance,
      totalChars: charPos,
      splitInfo,
      hasInlineOffsets,
      inlineOffsets,
    };
  }

  /**
   * Deduplicates simultaneous YTT/SRV3 shadow-layer stacks (e.g. 4 duplicate caption windows
   * rendered at the same timestamp with identical text and slight frame jitter up to 50ms).
   */
  function deduplicateShadowStacks(rawEntries) {
    const sorted = [...rawEntries].sort((a, b) => a.startMs - b.startMs);
    const deduped = [];

    for (const entry of sorted) {
      let matchIdx = -1;
      for (let i = deduped.length - 1; i >= 0; i--) {
        const prev = deduped[i];
        if (entry.startMs - prev.startMs > 50) break;
        if (prev.canonKey === entry.canonKey) {
          matchIdx = i;
          break;
        }
      }

      if (matchIdx === -1) {
        deduped.push(entry);
      } else {
        const existing = deduped[matchIdx];
        const existingScore =
          (existing.splitInfo ? 10 : 0) +
          (existing.hasInlineOffsets ? 5 : 0) +
          (existing.avgOpacity / 255) * 2 +
          existing.avgLuminance;
        const candidateScore =
          (entry.splitInfo ? 10 : 0) +
          (entry.hasInlineOffsets ? 5 : 0) +
          (entry.avgOpacity / 255) * 2 +
          entry.avgLuminance;

        const maxEndMs = Math.max(existing.endMs, entry.endMs);
        const minStartMs = Math.min(existing.startMs, entry.startMs);
        const edgeColor = existing.edgeColor || entry.edgeColor;

        if (candidateScore > existingScore) {
          deduped[matchIdx] = {
            ...entry,
            startMs: minStartMs,
            endMs: maxEndMs,
            durationMs: Math.max(0, maxEndMs - minStartMs),
            edgeColor,
          };
        } else {
          existing.startMs = minStartMs;
          existing.endMs = maxEndMs;
          existing.durationMs = Math.max(0, maxEndMs - minStartMs);
          if (!existing.edgeColor && edgeColor) existing.edgeColor = edgeColor;
        }
      }
    }

    return deduped;
  }

  function detectPalette(entries) {
    const pairCounts = new Map();
    const edgeCounts = new Map();

    for (const entry of entries) {
      if (entry.splitInfo && entry.splitInfo.litColor && entry.splitInfo.unlitColor) {
        const key = `${entry.splitInfo.litColor}|${entry.splitInfo.unlitColor}`;
        pairCounts.set(key, (pairCounts.get(key) || 0) + 1);
      }
      if (entry.edgeColor) {
        edgeCounts.set(entry.edgeColor, (edgeCounts.get(entry.edgeColor) || 0) + 1);
      }
    }

    if (pairCounts.size === 0) return null;

    let bestPair = null;
    let bestCount = 0;
    for (const [key, count] of pairCounts.entries()) {
      if (count > bestCount) {
        bestCount = count;
        bestPair = key;
      }
    }

    let bestEdge = null;
    let bestEdgeCount = 0;
    for (const [edge, count] of edgeCounts.entries()) {
      if (count > bestEdgeCount) {
        bestEdgeCount = count;
        bestEdge = edge;
      }
    }

    const [litColor, unlitColor] = bestPair.split('|');
    return {
      litColor,
      unlitColor,
      shadowColor: bestEdge || null,
    };
  }

  function resolveLitChars(entry, localPalette, globalPalette) {
    if (entry.splitInfo) {
      return entry.splitInfo.litChars;
    }
    const pal =
      localPalette && localPalette.litColor && localPalette.unlitColor
        ? localPalette
        : globalPalette;
    if (pal && entry.singleColor) {
      if (entry.singleColor === pal.litColor) return entry.totalChars;
      if (entry.singleColor === pal.unlitColor) return 0;
    }
    return null;
  }

  /**
   * Collapses karaoke steps, fade-in/fade-out frames, smooth `\kf` gradient frames,
   * per-verse color shifts, interleaved overlapping lines, and cumulative word-reveal lines
   * into clean unique lyric cues with accurate `vocalStartMs` / `vocalEndMs` / `beats`.
   *
   * Only splits consecutive identical lines when there is a real silence gap (>350ms)
   * OR a genuine highlight reset after singing at least ~78% of the line (repeated chorus!).
   */
  function collapseKaraokeSteps(entries, globalPalette, isRollingAsr) {
    const groups = [];

    for (const entry of entries) {
      let targetGroup = null;
      let isCumulativeMatch = false;

      // Search backwards across recent active groups (handles interleaved Line A / Line B overlaps!)
      for (let i = groups.length - 1; i >= 0; i--) {
        const g = groups[i];
        if (entry.startMs - g.startMs > 18000) break;

        const gapMs = entry.startMs - g.endMs;

        // 1. Exact canonical text match (contiguous or overlapping within 350ms)
        if (g.canonKey === entry.canonKey && gapMs <= 350) {
          const litChars = resolveLitChars(entry, g.localPalette, globalPalette);
          const litRatio =
            litChars !== null && entry.totalChars > 0 ? litChars / entry.totalChars : null;
          const isFadeFrame = entry.avgOpacity < 210;
          const groupSpanMs = Math.max(0, g.endMs - g.startMs);

          // Split ONLY on a genuine repeated-chorus highlight reset (not fade-in/out or animation frames!)
          const isPartialReset =
            !isFadeFrame &&
            g.hasHadPartialSplit &&
            g.maxLitRatio >= 0.78 &&
            groupSpanMs >= 600 &&
            litRatio !== null &&
            litRatio <= 0.45 &&
            (litRatio > 0 || (g.maxLitRatio >= 0.95 && entry.startMs >= g.endMs - 20)) &&
            entry.startMs >= g.lastLitAdvanceMs + 200;

          if (!isPartialReset) {
            targetGroup = g;
            break;
          }
          // If it was a genuine reset of this exact line, don't merge into an even older copy either
          break;
        }

        // 2. Non-ASR cumulative typewriter word-reveal ("Oh" -> "Oh Odin," -> "Oh Odin, have mercy")
        if (
          !isRollingAsr &&
          !g.hasHadPartialSplit &&
          gapMs <= 200 &&
          entry.startMs - g.lastStepStartMs <= 2000 &&
          entry.text.length <= 140 &&
          entry.canonKey.startsWith(g.canonKey + ' ')
        ) {
          targetGroup = g;
          isCumulativeMatch = true;
          break;
        }
      }

      if (targetGroup) {
        if (isCumulativeMatch) {
          targetGroup.text = entry.text;
          targetGroup.canonKey = entry.canonKey;
          targetGroup.totalChars = entry.totalChars;
          targetGroup.isCumulativeReveal = true;
          targetGroup.steps.push({ entry, revealedChars: entry.totalChars });
        } else {
          if (
            entry.splitInfo &&
            entry.splitInfo.litColor &&
            entry.splitInfo.unlitColor &&
            !targetGroup.localPalette
          ) {
            targetGroup.localPalette = {
              litColor: entry.splitInfo.litColor,
              unlitColor: entry.splitInfo.unlitColor,
            };
          }
          if (entry.splitInfo) {
            targetGroup.hasHadPartialSplit = true;
          }
          const litChars = resolveLitChars(entry, targetGroup.localPalette, globalPalette);
          const litRatio =
            litChars !== null && entry.totalChars > 0 ? litChars / entry.totalChars : null;
          if (litRatio !== null && litRatio > targetGroup.maxLitRatio + 0.01) {
            targetGroup.maxLitRatio = litRatio;
            targetGroup.lastLitAdvanceMs = entry.startMs;
          }
          targetGroup.steps.push({ entry, revealedChars: null });
          // Prefer keeping the longest / best-cased formatting (e.g., if multiline preserved)
          if (entry.text.includes('\n') && !targetGroup.text.includes('\n')) {
            targetGroup.text = entry.text;
          }
        }
        targetGroup.endMs = Math.max(targetGroup.endMs, entry.endMs);
        targetGroup.lastStepStartMs = Math.max(targetGroup.lastStepStartMs, entry.startMs);
      } else {
        const localPalette =
          entry.splitInfo && entry.splitInfo.litColor && entry.splitInfo.unlitColor
            ? { litColor: entry.splitInfo.litColor, unlitColor: entry.splitInfo.unlitColor }
            : null;
        const litChars = resolveLitChars(entry, localPalette, globalPalette);
        const litRatio =
          litChars !== null && entry.totalChars > 0 ? litChars / entry.totalChars : 0;

        groups.push({
          text: entry.text,
          canonKey: entry.canonKey,
          startMs: entry.startMs,
          endMs: entry.endMs,
          lastStepStartMs: entry.startMs,
          totalChars: entry.totalChars,
          localPalette,
          hasHadPartialSplit: Boolean(entry.splitInfo),
          isCumulativeReveal: false,
          maxLitRatio: litChars !== null ? litRatio : 0,
          lastLitAdvanceMs: entry.startMs,
          steps: [{ entry, revealedChars: entry.totalChars }],
        });
      }
    }

    // Build final cues with accurate vocalStartMs, vocalEndMs, and beats (second pass using finalized localPalette!)
    const cues = [];
    for (let i = 0; i < groups.length; i++) {
      const g = groups[i];
      const nextStart = i + 1 < groups.length ? groups[i + 1].startMs : null;
      let endMs = g.endMs;

      if (endMs <= g.startMs) {
        const fallbackEnd = nextStart !== null ? nextStart : g.startMs + 3000;
        endMs = Math.max(g.startMs + 400, Math.min(fallbackEnd, g.startMs + 5000));
      }

      // YouTube auto-generated (ASR) json3 uses a 2-line rolling window where each cue's
      // dDurationMs extends ~2-3s past when the next line starts being spoken.
      if (isRollingAsr && nextStart !== null && endMs > nextStart && nextStart > g.startMs + 150) {
        endMs = nextStart;
      }

      let vocalStartMs = g.startMs;
      let vocalEndMs = endMs;
      let beats = null;

      if (g.isCumulativeReveal && g.steps.length >= 2) {
        // Cumulative typewriter reveal: each step appends new word(s) at its exact startMs!
        const total = Math.max(1, g.totalChars);
        const rawBeats = [{ timeMs: g.steps[0].entry.startMs, progress: 0 }];
        for (let k = 0; k < g.steps.length; k++) {
          const st = g.steps[k];
          const progress = Math.min(1, st.revealedChars / total);
          const stepEnd =
            k + 1 < g.steps.length
              ? Math.max(st.entry.startMs + 30, g.steps[k + 1].entry.startMs)
              : endMs;
          const prev = rawBeats[rawBeats.length - 1];
          if (progress > prev.progress + 0.001) {
            rawBeats.push({ timeMs: Math.max(prev.timeMs + 10, stepEnd), progress });
          }
        }
        if (rawBeats.length >= 2) {
          const last = rawBeats[rawBeats.length - 1];
          if (last.progress < 0.999) {
            rawBeats.push({ timeMs: Math.max(last.timeMs + 20, endMs), progress: 1 });
          }
          vocalStartMs = rawBeats[0].timeMs;
          vocalEndMs = rawBeats[rawBeats.length - 1].timeMs;
          beats = rawBeats;
        }
      } else if (g.steps.length >= 2 && g.hasHadPartialSplit) {
        // True step-by-step YTT/SRV3 karaoke (2-color, 3+ color smooth `\kf`, spotlight, or opacity-sweep)
        // Two-pass resolve using the group's finalized per-verse `localPalette`!
        const resolved = g.steps.map((s) => ({
          entry: s.entry,
          litChars: resolveLitChars(s.entry, g.localPalette, globalPalette),
        }));

        // Anchor vocalStartMs at the FIRST step where highlighting actually begins (`litChars > 0`)!
        // Any preceding fade-in or unlit preview keeps all translated words cleanly white/unlit!
        const firstLitIdx = resolved.findIndex((r) => r.litChars !== null && r.litChars > 0);
        if (firstLitIdx >= 0) {
          vocalStartMs = resolved[firstLitIdx].entry.startMs;

          // Collect strictly advancing karaoke steps (ignoring trailing hold & fade-out frames!)
          const advances = [];
          let bestLit = 0;
          for (let k = firstLitIdx; k < resolved.length; k++) {
            const r = resolved[k];
            if (r.litChars === null || r.litChars <= bestLit + 0.01) continue;
            // Ignore dim fade-out frames once we're nearly done
            if (bestLit / g.totalChars >= 0.85 && r.entry.avgOpacity < 185) continue;
            bestLit = r.litChars;
            advances.push({
              startMs: r.entry.startMs,
              endMs: Math.min(endMs, r.entry.endMs),
              progress: Math.min(1, r.litChars / g.totalChars),
            });
          }

          if (advances.length >= 1) {
            const rawBeats = [{ timeMs: vocalStartMs, progress: 0 }];

            for (let a = 0; a < advances.length; a++) {
              const cur = advances[a];
              let stepFinishMs;

              if (a + 1 < advances.length) {
                // Word/phrase `a` finishes lighting when word/phrase `a+1` starts lighting!
                stepFinishMs = Math.max(cur.startMs + 25, advances[a + 1].startMs);
              } else {
                // Final word/phrase: avoid stretching across long silent hold or fade-out tail!
                const rawRemaining = Math.max(120, Math.min(endMs, cur.endMs) - cur.startMs);
                const prevBeat = rawBeats[rawBeats.length - 1];
                if (advances.length >= 2 && prevBeat.progress >= 0.15) {
                  const sungSpanMs = Math.max(120, cur.startMs - vocalStartMs);
                  const remainingProg = Math.max(0.08, cur.progress - prevBeat.progress);
                  const estLastMs = (sungSpanMs / prevBeat.progress) * remainingProg;
                  // Allow up to 1.45x natural pace (generous for held final sung notes), but clamp long silent holds!
                  const cappedDur = Math.min(
                    rawRemaining,
                    Math.max(360, Math.round(estLastMs * 1.45))
                  );
                  stepFinishMs = Math.min(endMs, cur.startMs + cappedDur);
                } else {
                  stepFinishMs = Math.min(endMs, cur.endMs);
                }
              }

              const prev = rawBeats[rawBeats.length - 1];
              if (cur.progress > prev.progress + 0.001) {
                rawBeats.push({
                  timeMs: Math.max(prev.timeMs + 10, stepFinishMs),
                  progress: cur.progress,
                });
              }
            }

            if (rawBeats.length >= 2) {
              const last = rawBeats[rawBeats.length - 1];
              if (last.progress < 0.999) {
                const extraEnd = Math.min(endMs, last.timeMs + 450);
                rawBeats.push({ timeMs: Math.max(last.timeMs + 20, extraEnd), progress: 1 });
              }
              vocalEndMs = rawBeats[rawBeats.length - 1].timeMs;
              beats = rawBeats;
            }
          }
        }
      } else if (g.steps.length >= 2) {
        // Multi-frame animated subtitle WITHOUT word-level color sweep (e.g., fade-in / fade-out / shake).
        // Anchor vocalStartMs/vocalEndMs to full-opacity frames so highlighting doesn't rush during fade-in/out!
        const opaqueSteps = g.steps.filter((s) => s.entry.avgOpacity >= 200);
        if (opaqueSteps.length > 0) {
          vocalStartMs = opaqueSteps[0].entry.startMs;
          const lastOpaqueEnd = Math.min(
            endMs,
            opaqueSteps[opaqueSteps.length - 1].entry.endMs
          );
          if (lastOpaqueEnd > vocalStartMs + 150) {
            vocalEndMs = lastOpaqueEnd;
          }
        }
      } else if (g.steps.length === 1 && g.steps[0].entry.hasInlineOffsets) {
        const e = g.steps[0].entry;
        const rawBeats = [{ timeMs: e.startMs, progress: 0 }];
        const total = e.totalChars || 1;
        for (let k = 0; k < e.inlineOffsets.length; k++) {
          const off = e.inlineOffsets[k];
          const nextTime =
            k + 1 < e.inlineOffsets.length
              ? Math.min(endMs, e.startMs + e.inlineOffsets[k + 1].tOffsetMs)
              : endMs;
          const progress = Math.min(1, (off.charStart + off.charLen) / total);
          const prev = rawBeats[rawBeats.length - 1];
          if (progress > prev.progress + 0.001) {
            rawBeats.push({
              timeMs: Math.max(prev.timeMs + 10, nextTime),
              progress,
            });
          }
        }
        if (rawBeats.length >= 2) {
          const last = rawBeats[rawBeats.length - 1];
          if (last.progress < 0.999) {
            rawBeats.push({ timeMs: Math.max(last.timeMs + 20, endMs), progress: 1 });
          }
          vocalStartMs = rawBeats[0].timeMs;
          vocalEndMs = rawBeats[rawBeats.length - 1].timeMs;
          beats = rawBeats;
        }
      }

      // Skip tiny stray animation artifacts (< 120ms) that duplicate an adjacent cue
      const prevCue = cues[cues.length - 1];
      if (
        prevCue &&
        prevCue.canonKey === g.canonKey &&
        endMs - g.startMs < 140 &&
        g.startMs - prevCue.endMs <= 450
      ) {
        prevCue.endMs = Math.max(prevCue.endMs, endMs);
        continue;
      }

      cues.push({
        id: cues.length,
        startMs: g.startMs,
        endMs,
        vocalStartMs,
        vocalEndMs,
        text: g.text,
        canonKey: g.canonKey,
        beats,
      });
    }

    // Clamp tiny rounding overlaps (<= 120ms) between sequential lines and strip internal canonKey
    for (let i = 0; i < cues.length; i++) {
      if (i < cues.length - 1) {
        const overlap = cues[i].endMs - cues[i + 1].startMs;
        if (overlap > 0 && overlap <= 120) {
          cues[i].endMs = cues[i + 1].startMs;
        }
      }
      delete cues[i].canonKey;
    }

    return cues;
  }

  /**
   * Main entry point for YouTube `fmt=json3` caption payload.
   *
   * @param {string|Object} json3Input
   * @param {{ isAsr?: boolean }} [options]
   */
  function parseJson3(json3Input, options) {
    const data = typeof json3Input === 'string' ? JSON.parse(json3Input) : json3Input;
    if (!data || !Array.isArray(data.events)) {
      return { cues: [], palette: null, hasKaraokeBeats: false };
    }

    const pens = Array.isArray(data.pens) ? data.pens : [];
    const rawEntries = [];
    let appendNewlineCount = 0;

    for (const ev of data.events) {
      if (!ev || !Array.isArray(ev.segs) || ev.segs.length === 0) continue;
      if (
        ev.aAppend === 1 &&
        ev.segs.length === 1 &&
        typeof ev.segs[0].utf8 === 'string' &&
        ev.segs[0].utf8.trim() === ''
      ) {
        appendNewlineCount++;
        continue;
      }
      const extracted = extractEventRuns(ev, pens);
      if (extracted) {
        rawEntries.push(extracted);
      }
    }

    if (rawEntries.length === 0) {
      return { cues: [], palette: null, hasKaraokeBeats: false };
    }

    const isRollingAsr = Boolean(options?.isAsr || appendNewlineCount >= 2);
    const deduped = deduplicateShadowStacks(rawEntries);
    const detectedPalette = isRollingAsr ? null : detectPalette(deduped);
    const cues = collapseKaraokeSteps(deduped, detectedPalette, isRollingAsr);
    const hasKaraokeBeats = cues.some((c) => Array.isArray(c.beats) && c.beats.length >= 2);
    const palette = hasKaraokeBeats && !isRollingAsr ? detectedPalette : null;

    return { cues, palette, hasKaraokeBeats };
  }

  function decodeXmlEntities(str) {
    return String(str)
      .replace(/&amp;/g, '&')
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>')
      .replace(/&quot;/g, '"')
      .replace(/&#39;/g, "'")
      .replace(/&apos;/g, "'")
      .replace(/&#(\d+);/g, (_, dec) => String.fromCodePoint(parseInt(dec, 10)))
      .replace(/&#x([0-9a-fA-F]+);/g, (_, hex) => String.fromCodePoint(parseInt(hex, 16)));
  }

  function parseXml(xmlText, options) {
    if (typeof xmlText !== 'string' || !xmlText.trim()) {
      return { cues: [], palette: null, hasKaraokeBeats: false };
    }

    const rawEntries = [];

    const pRegex = /<p\b([^>]*)>([\s\S]*?)<\/p>/gi;
    let m;
    while ((m = pRegex.exec(xmlText)) !== null) {
      const attrs = m[1];
      const inner = m[2];
      const tMatch = /\bt="(\d+)"/.exec(attrs);
      if (!tMatch) continue;
      const dMatch = /\bd="(\d+)"/.exec(attrs);
      const startMs = parseInt(tMatch[1], 10);
      const durationMs = dMatch ? parseInt(dMatch[1], 10) : 0;

      const sRegex = /<s\b([^>]*)>([\s\S]*?)<\/s>/gi;
      const segs = [];
      let sm;
      while ((sm = sRegex.exec(inner)) !== null) {
        const sAttrs = sm[1];
        const offMatch = /\bt="(\d+)"/.exec(sAttrs);
        segs.push({
          utf8: decodeXmlEntities(sm[2]),
          tOffsetMs: offMatch ? parseInt(offMatch[1], 10) : undefined,
        });
      }

      if (segs.length === 0) {
        const stripped = decodeXmlEntities(inner.replace(/<[^>]+>/g, ''));
        if (stripped.trim()) {
          segs.push({ utf8: stripped });
        }
      }

      const extracted = extractEventRuns(
        { tStartMs: startMs, dDurationMs: durationMs, segs },
        []
      );
      if (extracted) rawEntries.push(extracted);
    }

    if (rawEntries.length === 0) {
      const textRegex = /<text\b([^>]*)>([\s\S]*?)<\/text>/gi;
      while ((m = textRegex.exec(xmlText)) !== null) {
        const attrs = m[1];
        const inner = m[2];
        const startMatch = /\bstart="([\d.]+)"/.exec(attrs);
        if (!startMatch) continue;
        const durMatch = /\bdur="([\d.]+)"/.exec(attrs);
        const startMs = Math.round(parseFloat(startMatch[1]) * 1000);
        const durationMs = durMatch ? Math.round(parseFloat(durMatch[1]) * 1000) : 2500;
        const text = decodeXmlEntities(inner.replace(/<[^>]+>/g, ''));
        const extracted = extractEventRuns(
          { tStartMs: startMs, dDurationMs: durationMs, segs: [{ utf8: text }] },
          []
        );
        if (extracted) rawEntries.push(extracted);
      }
    }

    if (rawEntries.length === 0) {
      return { cues: [], palette: null, hasKaraokeBeats: false };
    }

    const deduped = deduplicateShadowStacks(rawEntries);
    const cues = collapseKaraokeSteps(deduped, null, Boolean(options?.isAsr));
    const hasKaraokeBeats = cues.some((c) => Array.isArray(c.beats) && c.beats.length >= 2);
    return { cues, palette: null, hasKaraokeBeats };
  }

  function parseTimedText(payload, options) {
    if (!payload) return { cues: [], palette: null, hasKaraokeBeats: false };
    if (typeof payload === 'object') return parseJson3(payload, options);
    const trimmed = String(payload).trim();
    if (!trimmed) return { cues: [], palette: null, hasKaraokeBeats: false };
    if (trimmed.startsWith('{')) {
      return parseJson3(trimmed, options);
    }
    if (trimmed.startsWith('<')) {
      return parseXml(trimmed, options);
    }
    return { cues: [], palette: null, hasKaraokeBeats: false };
  }

  return {
    intColorToHex,
    hexLuminance,
    normalizeCueText,
    canonicalKey,
    parseJson3,
    parseXml,
    parseTimedText,
  };
});
