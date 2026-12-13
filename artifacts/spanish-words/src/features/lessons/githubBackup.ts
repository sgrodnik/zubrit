const OWNER = "sgrodnik";
const REPOSITORY = "zubrit-backup";
const FILE_PATH = "zubrit-backup.json";
const API_URL = `https://api.github.com/repos/${OWNER}/${REPOSITORY}/contents/${FILE_PATH}`;
const API_VERSION = "2022-11-28";

export const GITHUB_BACKUP_TOKEN_KEY = "spanish-vocab-github-backup-token-v1";
export const GITHUB_BACKUP_SHA_KEY = "spanish-vocab-github-backup-sha-v1";

function headers(token: string): Record<string, string> {
  return {
    Accept: "application/vnd.github+json",
    Authorization: `Bearer ${token}`,
    "X-GitHub-Api-Version": API_VERSION,
  };
}

async function responseError(response: Response, operation: string): Promise<Error> {
  let message = `${response.status} ${response.statusText}`;
  try {
    const body = await response.json();
    if (typeof body.message === "string") message = body.message;
  } catch { /* use status text */ }
  return new Error(`${operation} (${response.status}): ${message}`);
}

function decodeContent(content: string): string {
  const binary = atob(content.replace(/\s/g, ""));
  const bytes = Uint8Array.from(binary, character => character.charCodeAt(0));
  return new TextDecoder().decode(bytes);
}

function encodeContent(content: string): string {
  const bytes = new TextEncoder().encode(content);
  let binary = "";
  for (let offset = 0; offset < bytes.length; offset += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + 0x8000));
  }
  return btoa(binary);
}

export async function readGitHubBackup(token: string, allowMissing = false): Promise<{ backup: unknown; sha: string } | null> {
  const response = await fetch(`${API_URL}?ref=main`, { headers: headers(token) });
  if (allowMissing && response.status === 404) return null;
  if (!response.ok) throw await responseError(response, "Reading backup");
  const file = await response.json();
  return { backup: JSON.parse(decodeContent(file.content)), sha: file.sha };
}

export async function readGitHubBackupCommitDate(token: string): Promise<string | null> {
  const url = `https://api.github.com/repos/${OWNER}/${REPOSITORY}/commits?path=${encodeURIComponent(FILE_PATH)}&per_page=1`;
  const response = await fetch(url, { headers: headers(token) });
  if (!response.ok) throw await responseError(response, "Reading backup date");
  const commits = await response.json();
  return commits[0]?.commit?.committer?.date ?? commits[0]?.commit?.author?.date ?? null;
}

export async function writeGitHubBackup(
  token: string,
  backup: unknown,
  knownSha: string | null,
): Promise<{ sha: string; cancelled: boolean }> {
  const currentResponse = await fetch(`${API_URL}?ref=main`, { headers: headers(token) });
  let sha: string | undefined;

  if (currentResponse.ok) {
    const currentFile = await currentResponse.json();
    if (knownSha && currentFile.sha !== knownSha) {
      throw new Error("The GitHub backup changed since the last sync. Load it before saving.");
    }
    if (!knownSha && !window.confirm("A backup already exists in GitHub. Replace it with this device's data?")) {
      return { sha: currentFile.sha, cancelled: true };
    }
    sha = currentFile.sha;
  } else if (currentResponse.status !== 404) {
    throw await responseError(currentResponse, "Checking remote backup");
  } else if (knownSha) {
    throw new Error("The GitHub backup was removed. Load or recreate it before saving.");
  }

  const response = await fetch(API_URL, {
    method: "PUT",
    headers: { ...headers(token), "Content-Type": "application/json" },
    body: JSON.stringify({
      message: "Update Zubrit backup",
      content: encodeContent(JSON.stringify(backup, null, 2)),
      ...(sha ? { sha } : {}),
      branch: "main",
    }),
  });
  if (!response.ok) throw await responseError(response, "Writing backup");
  const result = await response.json();
  return { sha: result.content.sha as string, cancelled: false };
}
