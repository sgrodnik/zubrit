import { useEffect, useState } from "react";

type WorkflowRun = {
  status: string;
  conclusion: string | null;
  updated_at: string;
  head_sha: string;
  head_commit?: { message?: string } | null;
};

type DeploymentData = {
  active: WorkflowRun | null;
  latest: WorkflowRun | null;
  successful: WorkflowRun | null;
};

export type DeploymentInfo = { data: DeploymentData | null; failed: boolean };

type DeploymentStatusProps = {
  palette: { fgMuted: string; fgVeryMuted: string; divider: string };
  locale: string;
  status: DeploymentInfo;
};

const API_URL = "https://api.github.com/repos/sgrodnik/zubrit/actions/workflows/deploy.yml/runs?branch=main&per_page=20";
const HISTORY_URL = "https://github.com/sgrodnik/zubrit/commits/main";

function commitTitle(run: WorkflowRun | null): string {
  if (!run) return "";
  return run.head_commit?.message?.split(/\r?\n/, 1)[0]?.trim() || run.head_sha.slice(0, 7);
}

function relativeTime(timestamp: string, now: number, locale: string): string {
  const elapsedMinutes = Math.max(0, Math.floor((now - new Date(timestamp).getTime()) / 60_000));
  if (!Number.isFinite(elapsedMinutes)) return "";
  const formatter = new Intl.RelativeTimeFormat(locale, { numeric: "auto", style: "short" });
  if (elapsedMinutes < 60) return formatter.format(-elapsedMinutes, "minute");
  const hours = Math.floor(elapsedMinutes / 60);
  if (hours < 24) return formatter.format(-hours, "hour");
  return formatter.format(-Math.floor(hours / 24), "day");
}

export function useDeploymentInfo(): DeploymentInfo {
  const [status, setStatus] = useState<DeploymentInfo>({ data: null, failed: false });

  useEffect(() => {
    let active = true;
    void fetch(API_URL, { headers: { Accept: "application/vnd.github+json" } })
      .then(response => {
        if (!response.ok) throw new Error(`GitHub API: ${response.status}`);
        return response.json() as Promise<{ workflow_runs?: WorkflowRun[] }>;
      })
      .then(body => {
        const runs = Array.isArray(body.workflow_runs) ? body.workflow_runs : [];
        const latest = runs[0] ?? null;
        const successful = runs.find(run => run.status === "completed" && run.conclusion === "success") ?? null;
        const running = runs.find(run => run.status !== "completed") ?? null;
        if (active) setStatus({ data: { active: running, latest, successful }, failed: false });
      })
      .catch(() => { if (active) setStatus({ data: null, failed: true }); });
    return () => { active = false; };
  }, []);

  return status;
}

export function DeploymentStatus({ palette, locale, status }: DeploymentStatusProps) {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    const interval = window.setInterval(() => setNow(Date.now()), 60_000);
    return () => window.clearInterval(interval);
  }, []);

  const localeIsRussian = locale.startsWith("ru");
  const { data, failed } = status;
  const activeTitle = commitTitle(data?.active ?? null);
  const successTitle = commitTitle(data?.successful ?? null);
  const latestFailed = Boolean(data?.latest && data.latest.status === "completed" && data.latest.conclusion !== "success"
    && (!data.successful || new Date(data.latest.updated_at).getTime() > new Date(data.successful.updated_at).getTime()));
  const lastSuccessAge = data?.successful ? relativeTime(data.successful.updated_at, now, locale) : "";

  let label = "";
  let commit = "";
  let fullTitle = "";
  let dotColor = palette.fgVeryMuted;
  if (data?.active) {
    commit = activeTitle;
    fullTitle = data.active.head_commit?.message ?? activeTitle;
    dotColor = "#d29922";
    label = localeIsRussian ? `Деплой идёт${lastSuccessAge ? ` · последний успешный ${lastSuccessAge}` : ""}` : `Deploying${lastSuccessAge ? ` · last successful ${lastSuccessAge}` : ""}`;
  } else if (data?.successful) {
    commit = successTitle;
    fullTitle = data.successful.head_commit?.message ?? successTitle;
    dotColor = latestFailed ? "#cf222e" : "#2da44e";
    label = latestFailed
      ? (localeIsRussian ? `Последний запуск не удался · публикация ${lastSuccessAge}` : `Latest run failed · published ${lastSuccessAge}`)
      : (localeIsRussian ? `Опубликовано ${lastSuccessAge}` : `Published ${lastSuccessAge}`);
  } else if (data?.latest) {
    commit = commitTitle(data.latest);
    fullTitle = data.latest.head_commit?.message ?? commit;
    dotColor = "#d29922";
    label = localeIsRussian ? "Деплой ещё не завершён" : "Deployment not completed";
  } else if (failed) {
    label = localeIsRussian ? "Статус деплоя недоступен" : "Deployment status unavailable";
  } else {
    return null;
  }

  return <div style={{ marginBottom: 10, borderBottom: `1px solid ${palette.divider}`, fontSize: 12, minWidth: 0 }}>
    <a href={HISTORY_URL} target="_blank" rel="noreferrer" title={fullTitle || label}
      style={{ display: "flex", alignItems: "center", gap: 7, minWidth: 0, padding: "5px 0", color: palette.fgMuted, textDecoration: "none" }}>
      <span aria-hidden="true" style={{ width: 7, height: 7, flex: "0 0 7px", borderRadius: "50%", background: dotColor }} />
      <span style={{ flex: "0 1 auto" }}>{label}</span>
      {commit && <span style={{ minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>· {commit}</span>}
    </a>
  </div>;
}
