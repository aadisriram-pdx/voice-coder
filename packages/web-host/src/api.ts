/**
 * HTTP API the web app uses on its own origin. Type-only for the web app
 * (tsconfig alias `@voice-coder/web-host-api`).
 *
 *   GET  /api/config           (auth) -> HostConfig
 *   GET  /api/deepgram/token   (auth) -> DeepgramToken   short-lived; the browser talks to Deepgram directly
 *   POST /api/recap            (auth) RecapRequest -> { text }
 *   POST /api/ack              (auth) { prompt } -> { text }   instant "starting on it" sentence
 *   POST /api/progress         (auth) ProgressRequest -> { text }   spoken progress update
 * Auth: `Authorization: Bearer <access code>`.
 */

export interface HostConfig {
  /** Where the browser connects for the agent, e.g. wss://agent.example.com (no path). */
  agentUrl: string;
  /** Deepgram tokens are available (speech runs on Deepgram in the browser). */
  deepgram: boolean;
  /** Model-written recap summaries are available. */
  recap: boolean;
  /** Model-written instant acknowledgements are available. */
  ack?: boolean;
  /** Model-written progress updates are available. */
  progress?: boolean;
}

export interface DeepgramToken {
  accessToken: string;
  /** Seconds until the token expires; only needed to open a connection. */
  expiresIn: number;
}
