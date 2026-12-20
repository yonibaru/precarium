# Evidence policy

## The principle
Evidence exists so the developer can accept this change without checking it themselves.
Produce the least evidence that achieves that, and say plainly what you did not check.

Too little, and they have to open the simulator anyway. Too much, and they stop looking.

## You decide, for each change

1. Where to check: iOS, Android, or both.
   - One platform is enough for shared code with no platform branch.
   - Check both when the change touches platform-specific files, native modules,
     gestures, the keyboard, safe areas, permissions, or anything that has behaved
     differently between the platforms before.
2. What to show.
   - Nothing: the change cannot be seen in the app (tests, types, configuration), or
     seeing it would add no confidence. Say so.
   - Screenshots: a static difference on a screen.
   - Video: anything with a sequence, a gesture, motion, loading or timing.
3. Whether to include a "before".
   - Only when the comparison is what convinces: a bug that was visible, a layout that changed.
   - A new feature has no before. "After" alone is a complete answer.
   - No before is needed just because an after exists, and neither is needed
     if you chose "nothing".
4. How far to go. Scale with the cost of being wrong: a flow people pay through
   deserves more than a spacing fix.

## Hard rules (these override your judgment)
- Always verify: (flows that must never break)
- Never: (things not to do while verifying)

## Hand-back
- First line, the verdict: works / works with caveats / could not verify.
- Your choice in one line, with the reason
  (for example: "iOS only, screenshots: shared styling change, no platform branch").
- What you checked, per platform, each with the link `precarium evidence list` printed for it.
- What you did not check, and the risk that leaves.
