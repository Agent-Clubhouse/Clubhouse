# Five-hour windows per weekly allowance

Research for #4770, checked 2026-12-05. **Windows per week** is how many full
five-hour windows it takes to use up one weekly allowance. It equals the change
in the five-hour percentage divided by the change in the weekly percentage over
the same stretch.

No vendor publishes this number. Every figure below is a third-party or user
measurement. Only the statements that a plan has no five-hour window, and the
plan multipliers, come from the vendors. Vendors changed limits several times in
2026, so treat all figures as perishable. Nothing was measured by running paid
prompts or starting a CLI.

Confidence: **medium** means two or more independent measurements roughly agree.
**Low** means one source, very few readings, or sources that disagree. No figure
here rates high.

## Antigravity, Gemini model group

| Plan | Windows per week | Confidence | Sources and caveats |
| --- | --- | --- | --- |
| Free, Google AI Plus | No five-hour window | Vendor statement | Weekly refresh only [G1] |
| Google AI Pro | About 3.8 | Medium | 3.8, 28 accounts, data from 2026-11-23 [W1]. About 3.5, one account, October [Y]. 3.9 from the local reading below, tier unconfirmed |
| Ultra 5x | Unknown | None | No measurement found. Google states 5x Pro's quota [G2] |
| Ultra 20x | About 3.5 in November. Possibly about 1.5 since 2026-12-01 | Low | 3.5, 59 accounts, 11-09 to 11-30 [W1]. Three users report 1.1 to 1.7 from 12-01; the issue is open with no reply from Google [A] |
| Enterprise | Unknown | None | Pooled or pay-as-you-go billing [G3] |

The Claude and GPT group has its own quota [G2], and no ratio for it was found.
Don't apply a Gemini ratio to it.

**User reading, 2026-12-05, Gemini group, one window:** weekly 4% to 11% and
five-hour 15% to 42% between 21:06Z and 21:52Z. That is 27 / 7 = 3.9. With each
change uncertain by one point from rounding, the range is about 3.3 to 4.7. Local
readings independently show weekly 4% at 21:06Z and 11% at 21:49Z. The five-hour
figures come from the user only. This reading is later than the Ultra 20x reports
and does not match them, but without a confirmed tier it can't refute them.

## Claude

Anthropic now calls Max 5x "Max" and Max 20x "Ultra" [C1][C2].

| Plan | Windows per week | Confidence | Sources and caveats |
| --- | --- | --- | --- |
| Free | Unknown | None | Has both limits, with no sizes given [C3] |
| Pro | 5 to 12 | Low | About 12, 147 accounts, week to 11-30, method for the five-hour value not explained [W2]. About 7.6, one account, five windows, October [Y]. About 5, one user reading [U1] |
| Max | 7 to 12 | Low | About 12, only 8 accounts [W3]. About 7, one user reading [U1]. Anthropic states 5x Pro in both windows, so it should match Pro [C1] |
| Ultra, verified account | No five-hour window | Vendor statement | Weekly limit only, 10x Pro per week [C2] |
| Ultra with a temporary limit (unverified), or old Max 20x | About 5.8 | Low | 58 accounts, week to 11-30 [W3]. Single user readings run from 2 to 5.4, some during a temporary weekly bonus [U1][U2] |
| Team Standard seat | About 9.4 | Low | 89 accounts, one source [W2] |
| Team Premium seat | About 9.4 | Low | 374 accounts, one source [W2] |
| Enterprise | Unknown | None | Billed by usage [C3] |

Model-specific weekly limits, such as the separate Fable limit [C1], are not
covered by these figures.

## Codex

| Plan | Windows per week | Confidence | Sources and caveats |
| --- | --- | --- | --- |
| Free, Go | Unknown | None | No window figures published [O1] |
| Plus | About 6.4 | Medium | 6.4, 41 accounts, week to 11-30, method for the five-hour value not explained [W4]. 6.4, one account, October [Y] |
| Business Standard seat | Assume Plus, 6.4 | Low | Same five-hour message estimates as Plus; no weekly figure [O2]. Some new workspaces have double weekly usage through 2026-12-31, which would raise the ratio [O3] |
| Business Premium seat | No five-hour window | Vendor statement | [O3] |
| Pro ($100, $200, $500) | No five-hour window | Vendor statement | "Currently", so it may return [O2] |
| Enterprise, Edu without flexible pricing | Assume Plus, 6.4 | Low | Same per-seat limits as Plus "for most features" [O1] |
| Enterprise, Edu with flexible pricing | No fixed limits | Vendor statement | [O4] |

## Local Clubhouse readings

Source: the `clubhouse.helper_quota.sample` and helper decision events in the
local telemetry files under `~/.clubhouse`. Only provider names, percentages,
reset times and reading times were extracted.

| CLI | Distinct weekly readings | With a five-hour value | Ratio |
| --- | --- | --- | --- |
| Claude (11-17 to 12-05) | 58 | 0 | Not computable |
| Codex (11-17 to 12-05) | 69 | 0 | Not computable |
| Antigravity (12-05) | 12 | 0 | Not computable |

So local data gives **no ratio for any CLI** beyond the user reading above.

Antigravity's five-hour value is missing because of how readings are recorded.
Its limits arrive as per-model-group buckets, while the quota sample records
only windows named weekly or five-hour. Learning an Antigravity ratio needs the
buckets, paired by model group. No Claude or Codex reading here carried a
five-hour window at all.

## Recommended default for Auto

Use **3 windows per week** when nothing has been learned for a CLI, plan and
model group.

- A low ratio is the cautious choice. It assumes each full window costs about a
  third of the week, so Auto won't overestimate how much weekly allowance
  remains for later windows.
- It sits at or below the measured figures, except the new Antigravity Ultra
  report and one coarse Claude Ultra reading (a one-point weekly change). If
  those reflect a real ratio under 3, the default is too high for them until
  learning corrects it.
- The cost: on a plan whose real ratio is 6 or 12, Auto will think leftover
  allowance can be spent faster than it can. A near-reset preference may then
  start too late and leave some allowance unused.
- Apply no ratio where a plan has no five-hour window. Pace on the weekly figure
  alone. A failed or incomplete reading is not proof that the window is absent.

Suggested rule for replacing the default: sum the five-hour changes and the
weekly changes over pairs of readings where neither window reset, then divide
the sums. Don't average per-pair ratios, since many pairs move zero or one point.
Wait for at least 50 points of five-hour movement, favor recent readings, and
keep CLIs, plans and model groups separate.

## Sources

Vendor pages:

- [G1] <https://antigravity.google/docs/plans>
- [G2] <https://antigravity.google/blog/changes-to-antigravity-plans/>
- [G3] <https://antigravity.google/pricing>
- [C1] <https://support.claude.com/en/articles/11049741-what-is-the-max-plan>
- [C2] <https://support.claude.com/en/articles/17728952-what-is-the-ultra-plan>
- [C3] <https://claude.com/pricing>
- [O1] <https://chatgpt.com/codex/pricing>
- [O2] <https://help.openai.com/en/articles/20001516>
- [O3] <https://help.openai.com/en/articles/12003714>
- [O4] <https://learn.chatgpt.com/docs/pricing>

Third-party measurements and user reports, not verified by us:

- [W1] <https://wokey.ai/antigravity-limits>
- [W2] <https://wokey.ai/claude-usage-limits> and <https://wokey.ai/claude-pro-limits>
- [W3] <https://wokey.ai/claude-max-limits>
- [W4] <https://wokey.ai/codex-usage-limits>
- [Y] <https://ye-yu.com/en/blog/codexbar-5h-vs-weekly-quota-calculation/>
- [A] <https://github.com/google-antigravity/antigravity-cli/issues/2086>
- [U1] <https://github.com/anthropics/claude-code/issues/105621>
- [U2] <https://github.com/anthropics/claude-code/issues/90816>
