import * as Sentry from "@sentry/node";

export function initSentry(): void {
  const dsn = process.env.SENTRY_DSN?.trim();

  // Telegram file URLs contain the bot token. Storage URLs can contain signed credentials.
  const ignoreOutgoingRequests = (url: string) => /^https?:\/\/(api\.telegram\.org\/|tracker\.luden-labs\.com\/uploads(?:\/|$))/i.test(url);
  Sentry.init({
    integrations: [
      Sentry.nativeNodeFetchIntegration({ignoreOutgoingRequests}),
      Sentry.httpIntegration({ignoreOutgoingRequests}),
    ],
    dsn,
    enabled: Boolean(dsn),
    environment: process.env.SENTRY_ENVIRONMENT ?? process.env.NODE_ENV ?? "development",
    release: process.env.SENTRY_RELEASE,
    sendDefaultPii: false,
    tracesSampleRate: Number(process.env.SENTRY_TRACES_SAMPLE_RATE ?? "0.1"),
    enableLogs: true,
  });
}

export function captureException(error: unknown, operation: string): void {
  Sentry.captureException(error, { tags: { operation } });
}
