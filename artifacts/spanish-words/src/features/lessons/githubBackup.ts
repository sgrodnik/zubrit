const FILE_PATH = "zubrit-backup.json";
const API_VERSION = "2022-11-28";

export type GitHubBackupRepository = { fullName: string; url: string; defaultBranch: string };

export const GITHUB_BACKUP_TOKEN_KEY = "spanish-vocab-github-backup-token-v1";
export const GITHUB_BACKUP_REPOSITORY_KEY = "spanish-vocab-github-backup-repository-v1";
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

export async function listGitHubBackupRepositories(token: string): Promise<GitHubBackupRepository[]> {
  const response = await fetch("https://api.github.com/user/repos?per_page=100&sort=full_name", { headers: headers(token), cache: "no-store" });
  if (!response.ok) throw await responseError(response, "Listing account repositories");
  const candidates = (await response.json()).filter((repository: any) => repository.private && repository.permissions?.push === true);
  const checked = await Promise.all(candidates.map(async (candidate: any) => {
    const access = await fetch(`https://api.github.com/repos/${candidate.full_name}`, { headers: headers(token), cache: "no-store" });
    if (access.status === 403 || access.status === 404) return null;
    if (!access.ok) throw await responseError(access, "Checking repository token access");
    const repository = await access.json();
    return {
      fullName: repository.full_name as string,
      url: repository.html_url as string,
      defaultBranch: (repository.default_branch as string) || "main",
    };
  }));
  return checked.filter((repository): repository is GitHubBackupRepository => repository !== null);
}

function contentsUrl(repository: GitHubBackupRepository): string {
  return `https://api.github.com/repos/${repository.fullName}/contents/${FILE_PATH}`;
}

export async function readGitHubBackup(token: string, repository: GitHubBackupRepository, allowMissing = false): Promise<{ backup: unknown; sha: string } | null> {
  const response = await fetch(`${contentsUrl(repository)}?ref=${encodeURIComponent(repository.defaultBranch)}`, { headers: headers(token), cache: "no-store" });
  if (allowMissing && response.status === 404) return null;
  if (!response.ok) throw await responseError(response, "Reading backup");
  const file = await response.json();
  return { backup: JSON.parse(decodeContent(file.content)), sha: file.sha };
}

export async function readGitHubBackupCommitDate(token: string, repository: GitHubBackupRepository): Promise<string | null> {
  const url = `https://api.github.com/repos/${repository.fullName}/commits?path=${encodeURIComponent(FILE_PATH)}&per_page=1&sha=${encodeURIComponent(repository.defaultBranch)}`;
  const response = await fetch(url, { headers: headers(token), cache: "no-store" });
  if (!response.ok) throw await responseError(response, "Reading backup date");
  const commits = await response.json();
  return commits[0]?.commit?.committer?.date ?? commits[0]?.commit?.author?.date ?? null;
}

export async function writeGitHubBackup(
  token: string,
  repository: GitHubBackupRepository,
  backup: unknown,
  knownSha: string | null,
): Promise<{ sha: string; cancelled: boolean }> {
  const currentResponse = await fetch(`${contentsUrl(repository)}?ref=${encodeURIComponent(repository.defaultBranch)}`, { headers: headers(token), cache: "no-store" });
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

  const response = await fetch(contentsUrl(repository), {
    method: "PUT",
    headers: { ...headers(token), "Content-Type": "application/json" },
    body: JSON.stringify({
      message: "Update Zubrit backup",
      content: encodeContent(JSON.stringify(backup, null, 2)),
      ...(sha ? { sha } : {}),
      branch: repository.defaultBranch,
    }),
  });
  if (!response.ok) throw await responseError(response, "Writing backup");
  const result = await response.json();
  return { sha: result.content.sha as string, cancelled: false };
}
