import { Ga4Adapter } from '../adapters/ga4.adapter';
import { SseStreamManager } from '../realtime/sseStreamManager';

export class RealtimePollingJob {
  private static interval: NodeJS.Timeout | null = null;
  private static ga4Adapter = new Ga4Adapter();
  private static isPolling = false;

  public static start(pollingIntervalMs = 20000): void {
    if (this.interval) return;

    this.interval = setInterval(async () => {
      // Skip a tick while the previous one still runs, so a slow older poll can't overwrite a newer count.
      if (this.isPolling) return;
      this.isPolling = true;
      try {
        const streamManager = SseStreamManager.getInstance();
        const activeDomains = streamManager.getActiveDomains();
        if (activeDomains.length === 0) {
          return; // No active subscribers connected, save CPU and quota
        }

        // Poll and broadcast independently for each active domain
        for (const domain of activeDomains) {
          try {
            const data = await this.ga4Adapter.getRealtimeActiveUsers(domain);
            if (data.status !== 'error' && data.activeUsers !== null) {
              streamManager.broadcastActiveVisitors(
                data.activeUsers,
                { byCountry: data.byCountry },
                domain
              );
            } else {
              // Item: Send null (unknown) when Google's live data fails, not 0
              streamManager.broadcastActiveVisitors(
                null,
                { error: data.error || 'Live data unavailable' },
                domain
              );
            }
          } catch (domainErr: any) {
            console.error(`[RealtimePollingJob] Polling error for ${domain}:`, domainErr);
            streamManager.broadcastActiveVisitors(
              null,
              { error: domainErr?.message || 'Live data polling error' },
              domain
            );
          }
        }
      } catch (err) {
        console.error('[RealtimePollingJob] Polling error:', err);
      } finally {
        this.isPolling = false;
      }
    }, pollingIntervalMs);
  }

  public static stop(): void {
    if (this.interval) {
      clearInterval(this.interval);
      this.interval = null;
    }
  }
}
