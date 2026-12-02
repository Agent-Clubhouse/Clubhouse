# Visible ignored-entry formatting controls

Part of #4072. The optional post-#4172 disclosure follow-up is separate from
#4134 N5/N7/N8. #4172 landed before this work began.

JSON escaping already made C0 controls, quotes and backslashes readable. It left
DEL/C1 controls, Unicode bidi controls and line/paragraph separators active in
ignored-entry labels. The displayed file and folder names now escape those BMP
characters as literal `\uXXXX` text. Ordinary Unicode remains readable. The
sensitive basename patterns use dot-all matching so an otherwise qualifying
nested name containing a separator is still individually disclosed under the
existing 64 KiB / 20-name limit.

Only labels and the qualifying-name presentation predicate change. The pinned
Git listing, raw file/folder identities, digest inputs and exclusion membership
remain raw. No contents or links are added. All existing entry/time/name/byte
bounds, folder collapsing and original confirmation/authority gates remain.

Two original red cases on 7505cbf57 were preserved privately: active formatting
characters in named file/folder output, and an omitted qualifying nested config
name containing a line separator. Parser fixtures also preserve original raw
exclusion identity, ordinary Unicode and JSON escaping. Final exact-head checks
are separately reported with the source checkpoint; iteration counts are not
added. No real filesystem/agent/native effect or device acceptance is claimed.
