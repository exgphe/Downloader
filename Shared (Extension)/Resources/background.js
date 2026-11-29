import "./media-core.js";
import "./download-engine.js";
import "./video-resolver.js";
import "./instagram-session.js";

const core = globalThis.DownloaderCore;
const NATIVE_APP = "com.livestreamers.Downloader";
const activeTabs = new Map();
const localize = (key, fallback) => browser.i18n.getMessage(key) || fallback;
async function sendNative(message) {
    try { return await browser.runtime.sendNativeMessage(NATIVE_APP, message); }
    catch { throw new Error(localize("nativeUnavailable", "Downloader could not reach the native extension. Enable the extension and reopen Safari.")); }
}

const engine = globalThis.DownloaderEngine.createDownloadEngine({
    localize,
    resolveVideos: globalThis.DownloaderVideoResolver.createVideoResolver({sendNative, localize}),
    async loadCheckpoint(postURL) {
        const key = `downloadCheckpoint:${postURL}`;
        return (await browser.storage.local.get(key))[key] || null;
    },
    async saveCheckpoint(postURL, checkpoint) {
        await browser.storage.local.set({[`downloadCheckpoint:${postURL}`]: checkpoint});
    },
    saveMedia(item, referrer) {
        return sendNative({type: "saveMedia", item, referrer});
    },
    onProgress(progress) {
        const target = activeTabs.get(progress.postURL);
        if (target !== undefined) browser.tabs.sendMessage(target, {type: "downloadProgress", ...progress}).catch(() => {});
    }
});

// Retain no expired retry history or signed CDN URLs in settings.
browser.storage.local.get(null).then(async entries => {
    const stale = Object.entries(entries).filter(([key, value]) => key.startsWith("downloadCheckpoint:") &&
        (!value?.created || Date.now() - value.created > 30 * 60 * 1000)).map(([key]) => key);
    // Remove obsolete external endpoint settings when upgrading.
    if ("resolverURL" in entries) stale.push("resolverURL");
    if ("resolverToken" in entries) stale.push("resolverToken");
    if (stale.length) await browser.storage.local.remove(stale);
}).catch(() => {});

browser.runtime.onMessage.addListener(async (request, sender) => {
    if (["importInstagramSession", "instagramSession", "clearInstagramSession"].includes(request?.type)) {
        if (!globalThis.DownloaderInstagramSession.isPopupSender(sender, path => browser.runtime.getURL(path))) {
            return {ok: false, code: "unauthorized", error: localize("unauthorizedDownload", "Unauthorized request.")};
        }
        try { return await sendNative(globalThis.DownloaderInstagramSession.nativeRequest(request)); }
        catch (error) {
            const code = ["instagramSessionMissing", "invalidInstagramSession"].includes(error.message) ? error.message : "instagramSessionFailed";
            return {ok: false, code, error: localize(code, "Could not sync Instagram login. Sign in to Instagram in Safari, allow website access, and try again.")};
        }
    }
    if (request?.type === "nativeStatus") {
        if (!globalThis.DownloaderInstagramSession.isPopupSender(sender, path => browser.runtime.getURL(path))) return {ok: false, error: localize("unauthorizedDownload", "Unauthorized request.")};
        try { return await sendNative({type: "status"}); }
        catch (error) { return {ok: false, error: error.message}; }
    }
    if (request?.type !== "downloadPost") return undefined;
    try {
        if (!Number.isInteger(sender.tab?.id)) throw new Error(localize("invalidDownload", "A browser tab is required."));
        let validated = core.validatePostRequest(request, sender.url || sender.tab.url, localize);
        activeTabs.set(validated.postURL, sender.tab.id);
        if (activeTabs.size > 100) activeTabs.delete(activeTabs.keys().next().value);
        if (validated.needsStoryResolution) {
            browser.tabs.sendMessage(sender.tab.id, {type: "downloadProgress", postURL: validated.postURL, phase: "resolving"}).catch(() => {});
            const result = await sendNative({type: "resolveStory", postURL: validated.postURL});
            if (!result?.ok) throw new Error(result?.error || localize("resolveFailed", "The Instagram Story could not be resolved."));
            validated = core.validatePostRequest({...request, postURL: validated.postURL,
                media: result.media, mediaSource: "metadata"}, sender.url || sender.tab.url, localize);
        }
        return await engine.download(validated);
    } catch (error) { return {ok: false, saved: 0, error: error.message}; }
});
