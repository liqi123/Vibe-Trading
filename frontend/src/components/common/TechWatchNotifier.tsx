import { useEffect, useRef } from "react";
import { toast } from "sonner";
import { api } from "@/lib/api";

type Alert = { id?: string; ts?: string; level?: string; msg?: string };

export function TechWatchNotifier() {
  const lastId = useRef(localStorage.getItem("tech-watch-last-id") || "");
  const booted = useRef(false);

  useEffect(() => {
    let dead = false;
    const pull = async () => {
      try {
        const qs = lastId.current ? `?since_id=${encodeURIComponent(lastId.current)}&limit=50` : "?limit=1";
        const r = await api.tools.get<{ alerts?: Alert[] }>(`/tech-watch/alerts${qs}`);
        const alerts = Array.isArray(r.alerts) ? r.alerts : [];
        if (!alerts.length) return;
        if (!booted.current) {
          const last = alerts[alerts.length - 1];
          if (last?.id) {
            lastId.current = String(last.id);
            localStorage.setItem("tech-watch-last-id", lastId.current);
          }
          booted.current = true;
          return;
        }
        for (const a of alerts) {
          if (dead) return;
          const msg = a.msg || "技术指标提醒";
          const lv = a.level || "mid";
          if (lv === "high") toast.error(msg, { description: a.ts });
          else if (lv === "low") toast(msg, { description: a.ts });
          else toast.warning(msg, { description: a.ts });
          if (a.id) lastId.current = String(a.id);
        }
        localStorage.setItem("tech-watch-last-id", lastId.current);
      } catch {
        /* ignore polling errors */
      }
    };
    pull();
    const t = setInterval(pull, 15000);
    return () => {
      dead = true;
      clearInterval(t);
    };
  }, []);

  return null;
}
