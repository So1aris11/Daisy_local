// The owner (P1-03, D-01): one Daisy, one owner — the system account
// that runs it. No accounts, no roles.
export interface User {
  /** Always the same id (the owner's rows carry it as owner_id). */
  id: string;
  /** The system account's login name. */
  username: string;
}
/** GET /api/me: the owner, and how this request was recognised. */
export interface Me extends User {
  /** How this request was recognised on this machine: the local web page or the command line. */
  channel: "web" | "cli";
  /** Local-only edition: the one local face (127.0.0.1). */
  face: "local";
}
