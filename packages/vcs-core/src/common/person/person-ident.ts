/**
 * Person identity (author, committer, tagger)
 *
 * Following JGit's PersonIdent format:
 * "Name <email> timestamp timezone"
 * Example: "John Doe <john@example.com> 1234567890 +0100"
 */
export interface PersonIdent {
  /** Display name */
  name: string;
  /** Email address */
  email: string;
  /** Unix timestamp in seconds */
  timestamp: number;
  /** Timezone offset string: "+HHMM" or "-HHMM" */
  tzOffset: string;
  /**
   * Set only on an ident read from a stored object whose line git's `split_ident_line`
   * (ident.c) reads in part: `"ident"` when the line has no `<...>` at all (name and email
   * empty, as git's readers then show nothing), `"date"` when it has a name and an email but
   * no date and zone (git's "person only", which `show_ident_date` prints as time 0, zone
   * `+0000`). The timestamp is then the one git's walks order by (commit.c
   * `parse_commit_date`: the number after the line's last `>`, else 0) and the zone `+0000`;
   * printers show no date. git walks and prints such objects; writers refuse such an ident
   * unless it is marked {@link verbatim}.
   */
  malformed?: "ident" | "date";
  /**
   * The line as it is stored (after `author `/`committer `/`tagger `), kept only with
   * {@link malformed}: the text a writer copies for a {@link verbatim} ident.
   */
  raw?: string;
  /**
   * Set only by a writer that copies a stored line as git does (sequencer.c `get_author` →
   * `commit_tree_extended`, replay.c): a malformed ident so marked is written as its
   * {@link raw} line instead of being refused. Readers never set it.
   */
  verbatim?: true;
}
