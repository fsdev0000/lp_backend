import { Request, Response } from 'express';

/** A new client gets the last count only if it is this recent (the poll runs every 20 s); older counts are dropped. */
const LAST_COUNT_MAX_AGE_MS = 60 * 1000;

export class SseStreamManager {
  private static instance: SseStreamManager;
  private clientsByDomain: Map<string, Set<Response>> = new Map();
  private lastActiveVisitorCountByDomain: Map<string, { count: number | null; at: number }> = new Map();
  private heartbeatInterval: NodeJS.Timeout | null = null;

  // Rate limiting & connection controls (Finding 14)
  private totalActiveConnections = 0;
  private connectionsByIp: Map<string, number> = new Map();
  private static readonly MAX_GLOBAL_SSE = 100;
  private static readonly MAX_PER_IP_SSE = 5;

  private constructor() {
    this.startHeartbeat();
  }

  public static getInstance(): SseStreamManager {
    if (!SseStreamManager.instance) {
      SseStreamManager.instance = new SseStreamManager();
    }
    return SseStreamManager.instance;
  }

  public normalizeDomain(domain?: string): string {
    const norm = (domain || 'leadersperformance.ae').toLowerCase().trim().replace(/^https?:\/\//, '').replace(/\/$/, '');
    if (norm === 'lioneleersteling.com' || norm.includes('lioneleersteling') || norm === 'le') {
      return 'lioneleersteling.com';
    }
    if (norm === 'leadersperformance.ae' || norm.includes('leadersperformance') || norm === 'lp' || !domain) {
      return 'leadersperformance.ae';
    }
    return norm;
  }

  public registerClient(req: Request, res: Response): void {
    const clientIp = req.ip || 'unknown-ip';
    const currentIpConnections = this.connectionsByIp.get(clientIp) || 0;

    if (this.totalActiveConnections >= SseStreamManager.MAX_GLOBAL_SSE) {
      res.status(429).json({ error: 'Global SSE connection limit reached. Try again later.' });
      return;
    }

    if (currentIpConnections >= SseStreamManager.MAX_PER_IP_SSE) {
      res.status(429).json({ error: 'Too many SSE connections from this IP.' });
      return;
    }

    this.totalActiveConnections += 1;
    this.connectionsByIp.set(clientIp, currentIpConnections + 1);

    const rawDomain = (req as any).crmDomain || (req.query.domain as string) || 'leadersperformance.ae';
    const canonicalDomain = this.normalizeDomain(rawDomain);

    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no'); // Disables Nginx/Traefik reverse proxy buffering
    res.flushHeaders?.();

    if (!this.clientsByDomain.has(canonicalDomain)) {
      this.clientsByDomain.set(canonicalDomain, new Set());
    }
    const domainClients = this.clientsByDomain.get(canonicalDomain)!;
    domainClients.add(res);

    const last = this.lastActiveVisitorCountByDomain.get(canonicalDomain);
    const fresh = last && Date.now() - last.at <= LAST_COUNT_MAX_AGE_MS ? last : null;

    // Send initial connection acknowledgment and domain-specific active visitor state (null if not yet fetched, failed,
    // or too old), with the time the count was taken
    res.write(`:connected\n\n`);
    res.write(
      `event: initial_state\ndata: ${JSON.stringify({
        activeVisitors: fresh ? fresh.count : null,
        domain: canonicalDomain,
        timestamp: new Date(fresh ? fresh.at : Date.now()).toISOString(),
        clientCount: domainClients.size,
      })}\n\n`
    );

    req.on('close', () => {
      this.totalActiveConnections = Math.max(0, this.totalActiveConnections - 1);
      const remainingForIp = (this.connectionsByIp.get(clientIp) || 1) - 1;
      if (remainingForIp <= 0) {
        this.connectionsByIp.delete(clientIp);
      } else {
        this.connectionsByIp.set(clientIp, remainingForIp);
      }

      const set = this.clientsByDomain.get(canonicalDomain);
      if (set) {
        set.delete(res);
        if (set.size === 0) {
          this.clientsByDomain.delete(canonicalDomain);
          // Polling stops without clients, so this count would only get older
          this.lastActiveVisitorCountByDomain.delete(canonicalDomain);
        }
      }
      res.end();
    });
  }

  public broadcastActiveVisitors(count: number | null, metadata: Record<string, any> = {}, targetDomain = 'leadersperformance.ae'): void {
    const canonicalDomain = this.normalizeDomain(targetDomain);
    this.lastActiveVisitorCountByDomain.set(canonicalDomain, { count, at: Date.now() });

    this.broadcastEvent(
      'active_visitors',
      {
        count,
        domain: canonicalDomain,
        timestamp: new Date().toISOString(),
        ...metadata,
      },
      canonicalDomain
    );
  }

  public broadcastLeadEvent(lead: Record<string, any>, targetDomain?: string): void {
    this.broadcastEvent(
      'inbound_lead',
      {
        lead,
        timestamp: new Date().toISOString(),
      },
      targetDomain ? this.normalizeDomain(targetDomain) : undefined
    );
  }

  public broadcastTelemetryAlert(alert: Record<string, any>, targetDomain?: string): void {
    this.broadcastEvent(
      'telemetry_alert',
      {
        alert,
        timestamp: new Date().toISOString(),
      },
      targetDomain ? this.normalizeDomain(targetDomain) : undefined
    );
  }

  /**
   * Broadcasts `notifications_changed` event without any personal/lead payload
   * so the logged-in CRM client knows to refetch /api/v1/notifications.
   */
  public broadcastNotificationsChanged(): void {
    this.broadcastEvent('notifications_changed', {});
  }

  public broadcastEvent(eventType: string, payload: Record<string, any>, targetDomain?: string): void {
    const message = `event: ${eventType}\ndata: ${JSON.stringify(payload)}\n\n`;

    if (targetDomain) {
      const canonical = this.normalizeDomain(targetDomain);
      const domainClients = this.clientsByDomain.get(canonical);
      if (domainClients) {
        for (const client of Array.from(domainClients)) {
          try {
            client.write(message);
          } catch {
            domainClients.delete(client);
          }
        }
      }
    } else {
      // Broadcast to all domains
      for (const [, clients] of this.clientsByDomain.entries()) {
        for (const client of Array.from(clients)) {
          try {
            client.write(message);
          } catch {
            clients.delete(client);
          }
        }
      }
    }
  }

  public resetLimitsForTests(): void {
    this.totalActiveConnections = 0;
    this.connectionsByIp.clear();
  }

  public getActiveClientCount(targetDomain?: string): number {
    if (targetDomain) {
      const canonical = this.normalizeDomain(targetDomain);
      return this.clientsByDomain.get(canonical)?.size || 0;
    }
    let total = 0;
    for (const set of this.clientsByDomain.values()) {
      total += set.size;
    }
    return total;
  }

  public getActiveDomains(): string[] {
    return Array.from(this.clientsByDomain.keys()).filter(
      (domain) => (this.clientsByDomain.get(domain)?.size || 0) > 0
    );
  }

  public stopHeartbeat(): void {
    if (this.heartbeatInterval) {
      clearInterval(this.heartbeatInterval);
      this.heartbeatInterval = null;
    }
  }

  private startHeartbeat(): void {
    if (this.heartbeatInterval) return;
    // 15s standard SSE heartbeat comment
    this.heartbeatInterval = setInterval(() => {
      for (const [, clients] of this.clientsByDomain.entries()) {
        for (const client of Array.from(clients)) {
          try {
            client.write(`:ping\n\n`);
          } catch {
            clients.delete(client);
          }
        }
      }
    }, 15000);
    this.heartbeatInterval.unref?.();
  }
}
