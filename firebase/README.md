# Ledger access rollout

This is a fragment for the shared family-meeting-log database. Do not deploy it as a replacement ruleset.

1. Back up the active rules. Preserve existing access for unrelated paths including the dashboard and calendar. Replace the two placeholders privately, outside Git. Remove all grants that also allow public or generic authenticated access to the three ledger collections. Firestore combines matching grants with OR.
2. Enable Google sign-in in Firebase Authentication and authorize jkm29.github.io. The ledger uses its own named app. Its initial server read of ledger_v1/_access needs no document and must be subject to the same rules as the ledger.
3. Test the combined rules before publishing. Both verified Google accounts must pass get, list and write. Deny anonymous, unverified, other accounts and password sign-ins. Verify unrelated app paths.
4. Coordinate publishing rules and the Pages release. Old pages lose access when rules take effect. Refresh each installed app and sign in. Check unauthenticated requests are denied in production. Never roll back to public access.
5. Explicit logout removes local notification settings and pending notifications and attempts to unsubscribe this installation. Web Push separately uses the family connection code.
