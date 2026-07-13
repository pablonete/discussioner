import { createServer } from "node:http";
import { execFile } from "node:child_process";
import { mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { joinSession, createCanvas } from "@github/copilot-sdk/extension";
import { renderHtml } from "./page.mjs";

const DRAFT_DIR = "draft";
const POST_FILE = "post.md";
const MAX_UPLOAD_BYTES = 10 * 1024 * 1024;
const EXTENSION_DIR = path.dirname(fileURLToPath(import.meta.url));

const servers = new Map();
let session;

function jsonResponse(res, status, payload) {
    const body = JSON.stringify(payload);
    res.writeHead(status, {
        "Content-Type": "application/json; charset=utf-8",
        "Content-Length": Buffer.byteLength(body),
        "Cache-Control": "no-store",
    });
    res.end(body);
}

function textResponse(res, status, body, contentType = "text/plain; charset=utf-8") {
    res.writeHead(status, {
        "Content-Type": contentType,
        "Content-Length": Buffer.byteLength(body),
        "Cache-Control": "no-store",
    });
    res.end(body);
}

function binaryResponse(res, status, body, contentType) {
    res.writeHead(status, {
        "Content-Type": contentType,
        "Content-Length": body.length,
        "Cache-Control": "no-store",
    });
    res.end(body);
}

function readRequestJson(req) {
    return new Promise((resolve, reject) => {
        const chunks = [];
        let total = 0;
        req.on("data", (chunk) => {
            total += chunk.length;
            if (total > MAX_UPLOAD_BYTES * 2) {
                reject(new Error("Request body is too large"));
                req.destroy();
                return;
            }
            chunks.push(chunk);
        });
        req.on("error", reject);
        req.on("end", () => {
            if (chunks.length === 0) {
                resolve({});
                return;
            }
            try {
                resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")));
            } catch (error) {
                reject(new Error(`Invalid JSON request: ${error.message}`));
            }
        });
    });
}

function run(cwd, command, args, options = {}) {
    return new Promise((resolve, reject) => {
        execFile(command, args, { cwd, maxBuffer: 20 * 1024 * 1024 }, (error, stdout, stderr) => {
            const result = {
                stdout: stdout.trim(),
                stderr: stderr.trim(),
                code: error?.code ?? 0,
            };
            if (error && !options.allowFailure) {
                reject(new Error(`${command} ${args.join(" ")} failed: ${result.stderr || result.stdout || error.message}`));
                return;
            }
            resolve(result);
        });
    });
}

async function git(cwd, args, options) {
    return run(cwd, "git", args, options);
}

async function gh(cwd, args, options) {
    return run(cwd, "gh", args, options);
}

async function repoRoot(cwd) {
    const result = await git(cwd, ["rev-parse", "--show-toplevel"]);
    return result.stdout;
}

async function gitDir(cwd) {
    const result = await git(cwd, ["rev-parse", "--git-dir"]);
    return path.isAbsolute(result.stdout) ? result.stdout : path.join(await repoRoot(cwd), result.stdout);
}

async function currentBranch(cwd) {
    const result = await git(cwd, ["branch", "--show-current"]);
    return result.stdout || "HEAD";
}

async function headSha(cwd) {
    const result = await git(cwd, ["rev-parse", "HEAD"]);
    return result.stdout;
}

async function currentPr(cwd) {
    const repo = await repoInfo(cwd);
    const branch = await currentBranch(cwd);
    const [owner] = repo.nameWithOwner.split("/");
    const result = await gh(cwd, ["api", "-X", "GET", `repos/${repo.nameWithOwner}/pulls`, "-f", `head=${owner}:${branch}`, "-f", "state=all", "-f", "per_page=10"], {
        allowFailure: true,
    });
    if (result.code === 0 && result.stdout) {
        try {
            const pulls = JSON.parse(result.stdout);
            const pull = pulls.find((item) => item.state === "open") || pulls[0];
            if (pull) {
                return {
                    number: pull.number,
                    url: pull.html_url,
                    state: pull.state.toUpperCase(),
                    isDraft: Boolean(pull.draft),
                    title: pull.title,
                    labels: pull.labels || [],
                };
            }
        } catch {
            // Fall through to the gh pr fallback.
        }
    }

    const fallback = await gh(cwd, ["pr", "view", "--json", "number,url,state,isDraft,title,labels"], { allowFailure: true });
    if (fallback.code !== 0 || !fallback.stdout) {
        return null;
    }
    try {
        return JSON.parse(fallback.stdout);
    } catch {
        return null;
    }
}

async function repoInfo(cwd) {
    const result = await gh(cwd, ["repo", "view", "--json", "nameWithOwner,url"], { allowFailure: true });
    if (result.code === 0 && result.stdout) {
        try {
            return JSON.parse(result.stdout);
        } catch {
            // Fall through to parsing the remote URL.
        }
    }

    const remote = await git(cwd, ["remote", "get-url", "origin"], { allowFailure: true });
    const match = remote.stdout.match(/github\.com[:/](.+?\/.+?)(?:\.git)?$/);
    if (!match) {
        throw new Error("Could not determine the GitHub repository. Configure an origin remote or authenticate gh.");
    }
    const nameWithOwner = match[1];
    return { nameWithOwner, url: `https://github.com/${nameWithOwner}` };
}

async function statePath(cwd) {
    const dir = path.join(await gitDir(cwd), "discussioner");
    await mkdir(dir, { recursive: true });
    return path.join(dir, "state.json");
}

async function readJsonFile(filePath, fallback) {
    try {
        return JSON.parse(await readFile(filePath, "utf8"));
    } catch (error) {
        if (error.code === "ENOENT") {
            return fallback;
        }
        throw error;
    }
}

async function readLocalState(cwd) {
    return readJsonFile(await statePath(cwd), {});
}

async function writeLocalState(cwd, nextState) {
    await writeFile(await statePath(cwd), `${JSON.stringify(nextState, null, 2)}\n`, "utf8");
}

async function draftPaths(cwd) {
    const root = await repoRoot(cwd);
    const draftDir = path.join(root, DRAFT_DIR);
    return {
        root,
        draftDir,
        postPath: path.join(draftDir, POST_FILE),
        legacyMetaPath: path.join(draftDir, "discussion.json"),
    };
}

async function pathExists(filePath) {
    try {
        await stat(filePath);
        return true;
    } catch (error) {
        if (error.code === "ENOENT") {
            return false;
        }
        throw error;
    }
}

function deriveTitle(markdown) {
    const heading = String(markdown || "").match(/^#\s+(.+)$/m);
    if (heading?.[1]?.trim()) {
        return heading[1].trim();
    }
    return "";
}

async function readDraft(cwd) {
    const paths = await draftPaths(cwd);
    const filePost = (await pathExists(paths.postPath)) ? await readFile(paths.postPath, "utf8") : "";
    const localState = await readLocalState(cwd);
    const parsed = parsePostFile(filePost);
    return {
        title: parsed.title,
        categoryId: localState.categoryId || "",
        categoryName: localState.categoryName || "",
        post: parsed.body,
    };
}

function normalizeDraftInput(input) {
    const rawPost = typeof input.post === "string" ? input.post : "";
    const parsed = parsePostFile(rawPost);
    const post = parsed.body;
    const title = typeof input.title === "string" && input.title.trim() ? input.title.trim() : deriveTitle(rawPost);
    return {
        title,
        categoryId: typeof input.categoryId === "string" ? input.categoryId.trim() : "",
        categoryName: typeof input.categoryName === "string" ? input.categoryName.trim() : "",
        post,
    };
}

function parsePostFile(markdown) {
    const text = String(markdown || "");
    const match = text.match(/^#\s+(.+?)[ \t]*(?:\r?\n|$)/);
    if (!match) {
        return { title: "", body: text };
    }
    return {
        title: match[1].trim(),
        body: text.slice(match[0].length).replace(/^\r?\n/, ""),
    };
}

function formatPostFile(title, body) {
    const normalizedBody = String(body || "").replace(/^\s*\r?\n/, "");
    const trimmedTitle = String(title || "").trim();
    if (!trimmedTitle) {
        return normalizedBody;
    }
    return `# ${trimmedTitle}\n\n${normalizedBody}`.replace(/\s*$/, "\n");
}

async function saveDraft(cwd, input) {
    const normalized = normalizeDraftInput(input);
    const paths = await draftPaths(cwd);
    await mkdir(paths.draftDir, { recursive: true });
    await writeFile(paths.postPath, formatPostFile(normalized.title, normalized.post), "utf8");
    await rm(paths.legacyMetaPath, { force: true });
    await writeLocalState(cwd, {
        categoryId: normalized.categoryId,
        categoryName: normalized.categoryName,
    });
    return normalized;
}

function safeImageName(originalName) {
    const parsed = path.parse(String(originalName || "image"));
    const base = parsed.name
        .toLowerCase()
        .replace(/[^a-z0-9._-]+/g, "-")
        .replace(/^-+|-+$/g, "")
        .slice(0, 80) || "image";
    const ext = parsed.ext.toLowerCase().replace(/[^a-z0-9.]/g, "") || ".png";
    return `${base}${ext}`;
}

async function uniqueDraftFile(draftDir, fileName) {
    const parsed = path.parse(fileName);
    let candidate = fileName;
    let index = 1;
    while (await pathExists(path.join(draftDir, candidate))) {
        candidate = `${parsed.name}-${index}${parsed.ext}`;
        index += 1;
    }
    return candidate;
}

async function saveUploadedImages(cwd, files) {
    if (!Array.isArray(files) || files.length === 0) {
        return [];
    }
    const paths = await draftPaths(cwd);
    await mkdir(paths.draftDir, { recursive: true });
    const saved = [];

    for (const file of files) {
        const mime = String(file.mime || "");
        if (!mime.startsWith("image/")) {
            throw new Error(`Rejected ${file.name || "file"} because only image uploads are supported`);
        }
        const data = Buffer.from(String(file.dataBase64 || ""), "base64");
        if (data.length === 0) {
            throw new Error(`Rejected ${file.name || "file"} because it was empty`);
        }
        if (data.length > MAX_UPLOAD_BYTES) {
            throw new Error(`Rejected ${file.name || "file"} because it exceeds ${MAX_UPLOAD_BYTES / 1024 / 1024} MB`);
        }
        const fileName = await uniqueDraftFile(paths.draftDir, safeImageName(file.name));
        await writeFile(path.join(paths.draftDir, fileName), data);
        const alt = String(file.alt || path.parse(fileName).name).replace(/[\]\n\r]/g, " ").trim() || "image";
        saved.push({
            fileName,
            path: `${DRAFT_DIR}/${fileName}`,
            markdown: `![${alt}](./${fileName})`,
        });
    }
    return saved;
}

async function gitStatus(cwd) {
    const result = await git(cwd, ["status", "--porcelain", "--", DRAFT_DIR], { allowFailure: true });
    return result.stdout;
}

async function commitAndPushDraft(cwd, message) {
    await git(cwd, ["add", DRAFT_DIR]);
    const status = await gitStatus(cwd);
    let committed = false;
    if (status) {
        await git(cwd, ["commit", "-m", message || "Update discussion draft"]);
        committed = true;
    }

    const branch = await currentBranch(cwd);
    if (branch === "HEAD") {
        throw new Error("Cannot push draft updates from a detached HEAD. Check out a branch first.");
    }

    const upstream = await git(cwd, ["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}"], { allowFailure: true });
    if (upstream.code === 0 && upstream.stdout) {
        await git(cwd, ["push"]);
    } else {
        await git(cwd, ["push", "-u", "origin", branch]);
    }

    return { committed, branch };
}

async function discussionCategories(cwd) {
    const repo = await repoInfo(cwd);
    const [owner, name] = repo.nameWithOwner.split("/");
    const query = `query($owner:String!,$name:String!){
      repository(owner:$owner,name:$name){
        id
        discussionCategories(first:50){ nodes { id name slug emoji } }
      }
    }`;
    const result = await gh(cwd, ["api", "graphql", "-f", `query=${query}`, "-F", `owner=${owner}`, "-F", `name=${name}`], {
        allowFailure: true,
    });
    if (result.code !== 0 || !result.stdout) {
        return { repo, repositoryId: "", categories: [], error: result.stderr || result.stdout || "Could not load discussion categories" };
    }
    const parsed = JSON.parse(result.stdout);
    const repository = parsed.data?.repository;
    return {
        repo,
        repositoryId: repository?.id || "",
        categories: repository?.discussionCategories?.nodes || [],
        error: "",
    };
}

function encodePathSegments(relativePath) {
    return relativePath
        .split("/")
        .map((segment) => encodeURIComponent(segment))
        .join("/");
}

function isExternalMarkdownUrl(url) {
    return /^(?:[a-z][a-z0-9+.-]*:|#|\/)/i.test(url);
}

async function postWithRawImageUrls(cwd, markdown) {
    const info = await repoInfo(cwd);
    const sha = await headSha(cwd);
    const base = `https://raw.githubusercontent.com/${info.nameWithOwner}/${sha}/`;
    const paths = await draftPaths(cwd);

    return String(markdown).replace(/!\[([^\]]*)\]\(([^)\s]+)(\s+"[^"]*")?\)/g, (match, alt, rawUrl, title = "") => {
        const unquoted = rawUrl.replace(/^<|>$/g, "");
        if (isExternalMarkdownUrl(unquoted)) {
            return match;
        }
        const normalized = unquoted.startsWith("./")
            ? `${DRAFT_DIR}/${unquoted.slice(2)}`
            : unquoted.startsWith(`${DRAFT_DIR}/`)
              ? unquoted
              : `${DRAFT_DIR}/${unquoted}`;
        const absolute = path.resolve(paths.root, normalized);
        if (!absolute.startsWith(`${paths.draftDir}${path.sep}`)) {
            return match;
        }
        return `![${alt}](${base}${encodePathSegments(normalized)}${title || ""})`;
    });
}

async function publishDiscussion(cwd, input) {
    const draft = await saveDraft(cwd, input);
    await commitAndPushDraft(cwd, "Publish discussion draft assets");

    const categoryData = await discussionCategories(cwd);
    if (!categoryData.repositoryId) {
        throw new Error(categoryData.error || "GitHub Discussions are not available for this repository");
    }
    const categoryId = draft.categoryId || categoryData.categories[0]?.id;
    if (!categoryId) {
        throw new Error("Choose a GitHub Discussion category before publishing.");
    }

    const body = await postWithRawImageUrls(cwd, draft.post);
    const mutation = `mutation($repositoryId:ID!,$categoryId:ID!,$title:String!,$body:String!){
      createDiscussion(input:{repositoryId:$repositoryId,categoryId:$categoryId,title:$title,body:$body}) {
        discussion { number url title }
      }
    }`;
    const result = await gh(cwd, [
        "api",
        "graphql",
        "-f",
        `query=${mutation}`,
        "-f",
        `repositoryId=${categoryData.repositoryId}`,
        "-f",
        `categoryId=${categoryId}`,
        "-f",
        `title=${draft.title}`,
        "-f",
        `body=${body}`,
    ]);
    const discussion = JSON.parse(result.stdout).data?.createDiscussion?.discussion;
    if (!discussion?.url) {
        throw new Error("GitHub did not return a discussion URL after publishing.");
    }

    const pr = await currentPr(cwd);
    if (pr?.number && pr.state === "OPEN") {
        await gh(cwd, ["pr", "close", String(pr.number), "--comment", `Published as GitHub Discussion: ${discussion.url}`], {
            allowFailure: true,
        });
    }

    return { discussion, closedPr: pr?.number || null };
}

async function buildState(cwd) {
    const [draft, branch, repo, pr, categories, status] = await Promise.all([
        readDraft(cwd),
        currentBranch(cwd),
        repoInfo(cwd),
        currentPr(cwd),
        discussionCategories(cwd),
        gitStatus(cwd),
    ]);

    return {
        draft,
        branch,
        repo,
        pr,
        categories: categories.categories,
        categoriesError: categories.error,
        dirty: Boolean(status),
        draftPath: `${DRAFT_DIR}/${POST_FILE}`,
    };
}

async function requestSessionPr(cwd, draft, branch) {
    const body = [
        "This is a revision vehicle for a GitHub Discussion draft.",
        "",
        `Draft file: \`${DRAFT_DIR}/${POST_FILE}\``,
        "",
        "Please leave this PR unmerged. It will be closed after the Discussion is published.",
    ].join("\n");

    await session.send({
        displayPrompt: "Create a draft PR for the Discussioner post",
        prompt: [
            "The user clicked **Create draft PR** in the Discussioner canvas.",
            "",
            `The extension has saved, committed, and pushed \`${DRAFT_DIR}/${POST_FILE}\` plus any images on branch \`${branch}\`.`,
            "Create a draft pull request for this current session using the built-in `create_pull_request` tool so the app attaches the PR to this session.",
            "",
            "Use these exact values:",
            `Title: DO-NOT-MERGE: ${draft.title}`,
            `Body:\n${body}`,
            "Draft: true",
            "",
            "After the PR is created, ensure it is tagged `DO-NOT-MERGE`: create the label if needed with `gh label create DO-NOT-MERGE --color b60205 --description \"Revision vehicle; do not merge\"`, then add it to the PR with `gh pr edit --add-label DO-NOT-MERGE`.",
            "Do not merge the PR.",
        ].join("\n"),
    });
}

async function handleApi(req, res, cwd) {
    const url = new URL(req.url, "http://127.0.0.1");
    try {
        if (req.method === "GET" && url.pathname === "/api/state") {
            jsonResponse(res, 200, await buildState(cwd));
            return;
        }

        if (req.method === "POST" && url.pathname === "/api/upload") {
            const payload = await readRequestJson(req);
            const saved = await saveUploadedImages(cwd, payload.files);
            jsonResponse(res, 200, { ok: true, files: saved, state: await buildState(cwd) });
            return;
        }

        if (req.method === "POST" && url.pathname === "/api/commit") {
            const payload = await readRequestJson(req);
            const draft = await saveDraft(cwd, payload);
            const result = await commitAndPushDraft(cwd, payload.message || `Update discussion draft: ${draft.title}`);
            jsonResponse(res, 200, { ok: true, ...result, state: await buildState(cwd) });
            return;
        }

        if (req.method === "POST" && url.pathname === "/api/create-pr") {
            const payload = await readRequestJson(req);
            const draft = await saveDraft(cwd, payload);
            const result = await commitAndPushDraft(cwd, `Create discussion draft: ${draft.title}`);
            const existingPr = await currentPr(cwd);
            if (!existingPr || existingPr.state !== "OPEN") {
                await requestSessionPr(cwd, draft, result.branch);
            }
            jsonResponse(res, 202, {
                ok: true,
                message: existingPr?.state === "OPEN"
                    ? "The draft was pushed and the existing PR for this session branch will be used."
                    : "The draft was pushed and the current Copilot session was asked to create the attached draft PR.",
                ...result,
                pr: existingPr,
                state: await buildState(cwd),
            });
            return;
        }

        if (req.method === "POST" && url.pathname === "/api/publish") {
            const payload = await readRequestJson(req);
            const result = await publishDiscussion(cwd, payload);
            jsonResponse(res, 200, { ok: true, ...result, state: await buildState(cwd) });
            return;
        }

        textResponse(res, 404, "Not found");
    } catch (error) {
        jsonResponse(res, 500, { ok: false, error: error.message });
    }
}

function contentTypeFor(filePath) {
    switch (path.extname(filePath).toLowerCase()) {
        case ".css":
            return "text/css; charset=utf-8";
        case ".js":
            return "text/javascript; charset=utf-8";
        case ".avif":
            return "image/avif";
        case ".gif":
            return "image/gif";
        case ".jpg":
        case ".jpeg":
            return "image/jpeg";
        case ".png":
            return "image/png";
        case ".svg":
            return "image/svg+xml";
        case ".webp":
            return "image/webp";
        default:
            return "application/octet-stream";
    }
}

async function serveRendererAsset(req, res, pathname) {
    if (req.method !== "GET") {
        textResponse(res, 405, "Method not allowed");
        return;
    }
    const fileName = path.basename(pathname);
    if (!["renderer.css", "renderer.js"].includes(fileName)) {
        textResponse(res, 404, "Renderer asset not found");
        return;
    }
    const filePath = path.join(EXTENSION_DIR, fileName);
    binaryResponse(res, 200, await readFile(filePath), contentTypeFor(filePath));
}

async function serveDraftAsset(req, res, cwd, pathname) {
    if (req.method !== "GET") {
        textResponse(res, 405, "Method not allowed");
        return;
    }
    let relativePath;
    try {
        relativePath = decodeURIComponent(pathname.slice(`/${DRAFT_DIR}/`.length));
    } catch {
        textResponse(res, 400, "Invalid draft asset path");
        return;
    }
    if (!relativePath || relativePath.includes("..") || path.isAbsolute(relativePath)) {
        textResponse(res, 400, "Invalid draft asset path");
        return;
    }
    const paths = await draftPaths(cwd);
    const filePath = path.resolve(paths.draftDir, relativePath);
    if (!filePath.startsWith(`${paths.draftDir}${path.sep}`)) {
        textResponse(res, 403, "Draft asset path is outside draft/");
        return;
    }
    try {
        binaryResponse(res, 200, await readFile(filePath), contentTypeFor(filePath));
    } catch (error) {
        if (error.code === "ENOENT") {
            textResponse(res, 404, "Draft asset not found");
            return;
        }
        throw error;
    }
}

async function startServer(instanceId, cwd) {
    const server = createServer(async (req, res) => {
        try {
            const url = new URL(req.url, "http://127.0.0.1");
            if (url.pathname.startsWith("/api/")) {
                await handleApi(req, res, cwd);
                return;
            }
            if (url.pathname === "/renderer.css" || url.pathname === "/renderer.js") {
                await serveRendererAsset(req, res, url.pathname);
                return;
            }
            if (url.pathname.startsWith(`/${DRAFT_DIR}/`)) {
                await serveDraftAsset(req, res, cwd, url.pathname);
                return;
            }
            if (req.method === "GET" && (url.pathname === "/" || url.pathname === "/index.html")) {
                textResponse(res, 200, renderHtml(instanceId), "text/html; charset=utf-8");
                return;
            }
            textResponse(res, 404, "Not found");
        } catch (error) {
            textResponse(res, 500, error.message || "Canvas server error");
        }
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    const port = typeof address === "object" && address ? address.port : 0;
    return { server, url: `http://127.0.0.1:${port}/`, cwd };
}

session = await joinSession({
    canvases: [
        createCanvas({
            id: "discussioner",
            displayName: "Discussioner",
            description: "Draft GitHub Discussion posts in markdown, collect feedback through a DO-NOT-MERGE draft PR, and publish the final discussion.",
            actions: [
                {
                    name: "get_state",
                    description: "Read the current Discussioner draft state for the canvas instance.",
                    handler: async (ctx) => buildState(servers.get(ctx.instanceId)?.cwd || ctx.session?.workingDirectory || process.cwd()),
                },
            ],
            open: async (ctx) => {
                const cwd = ctx.session?.workingDirectory || process.cwd();
                let entry = servers.get(ctx.instanceId);
                if (!entry) {
                    entry = await startServer(ctx.instanceId, cwd);
                    servers.set(ctx.instanceId, entry);
                }
                return {
                    title: "Discussioner",
                    status: `${DRAFT_DIR}/${POST_FILE}`,
                    url: entry.url,
                };
            },
            onClose: async (ctx) => {
                const entry = servers.get(ctx.instanceId);
                if (entry) {
                    servers.delete(ctx.instanceId);
                    await new Promise((resolve) => entry.server.close(() => resolve()));
                }
            },
        }),
    ],
});
