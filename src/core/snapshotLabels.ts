// The labels Vibe Review gives its snapshots (see GitSnapshot.take). Shared by the host, which
// takes and prunes snapshots by label (BaselineService), and the webview, which names them in
// the "Compare with" menu. Plain constants, so both sides can import them.

/** The snapshot taken when a session starts (for now: when a window first opens the panel). */
export const SESSION_START_LABEL = 'session start';
/** A snapshot taken by hand (the Take Snapshot command or "Take snapshot now"). */
export const MANUAL_LABEL = 'manual';
