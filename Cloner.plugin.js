/**
 * @name Cloner
 * @author KiernenIrons
 * @description Grab emojis and stickers from any server and add them to your own with a simple right-click.
 * @version 1.0.0
 * @source https://github.com/KiernenIrons/Cloner
 */

module.exports = (() => {
    const config = {
        info: {
            name: "Cloner",
            authors: [{ name: "Kiernen Irons", discord_id: "TrueBeast" }],
            version: "1.0.0",
            description: "Grab emojis and stickers from any server and add them to your own with a simple right-click."
        }
    };

    // Discord upload size caps
    const MAX_EMOJI_SIZE = 256 * 1024;
    const MAX_STICKER_SIZE = 512 * 1024;

    // Sticker capacity per server boost tier
    const STICKER_CAP = { 0: 5, 1: 15, 2: 30, 3: 60 };

    // File extensions for each sticker format type
    const FORMAT_EXTENSIONS = { 1: "png", 2: "png", 3: "json", 4: "gif" };

    // Valid emoji name: 2-32 word chars
    const VALID_NAME = /^\w{2,32}$/i;

    // Image sizes to try (largest first, we stop when it fits)
    const DOWNLOAD_SIZES = [4096, 2048, 1024, 512, 256, 128, 64, 32, 16];

    return class Cloner {
        constructor() {
            this._cleanups = [];
            this._moduleCache = {};
            this._pendingTarget = null;
        }

        // =============================================
        // Plugin lifecycle
        // =============================================

        start() {
            this._setupContextMenuInjection();
            BdApi.UI.showToast("Cloner started", { type: "success" });
        }

        stop() {
            this._cleanups.forEach(fn => fn());
            this._cleanups = [];
            this._moduleCache = {};
            this._pendingTarget = null;
            BdApi.UI.showToast("Cloner stopped", { type: "info" });
        }

        // =============================================
        // Internal module accessors (lazy + cached)
        // =============================================

        _getStore(key) {
            return this._moduleCache[key] ??= BdApi.Webpack.getStore(key);
        }

        _getModule(key, filter, opts = {}) {
            return this._moduleCache[key] ??= BdApi.Webpack.getModule(filter, opts);
        }

        get guildStore()      { return this._getStore("GuildStore"); }
        get userStore()       { return this._getStore("UserStore"); }
        get emojiStore()      { return this._getStore("EmojiStore"); }
        get stickerStore()    { return this._getStore("StickersStore"); }
        get permissionStore() { return this._getStore("PermissionStore"); }

        get http() {
            return this._getModule("_http", m => m.get && m.post && m.patch && m.del);
        }

        get endpoints() {
            return this._getModule("_endpoints", m => m.Endpoints);
        }

        get permBits() {
            return this._getModule("_permBits", m => m.CREATE_GUILD_EXPRESSIONS, { searchExports: true });
        }

        get dispatcher() {
            return this._getModule("_dispatcher", m => m.dispatch && m.subscribe);
        }

        get emojiUploadFn() {
            return this._getModule("_emojiUpload", m => {
                if (typeof m !== "function") return false;
                const src = m.toString();
                return src.includes("EMOJI_UPLOAD_START") || src.includes("GUILD_EMOJIS(");
            }, { searchExports: true });
        }

        get maxEmojiSlotsFn() {
            return this._getModule("_maxEmoji", m => {
                if (typeof m !== "function") return false;
                return m.toString().includes("additionalEmojiSlots");
            }, { searchExports: true });
        }

        // =============================================
        // URL helpers
        // =============================================

        _buildEmojiUrl(emojiId, size = 128) {
            return `https://cdn.discordapp.com/emojis/${emojiId}.webp?size=${size}&quality=lossless&animated=true`;
        }

        _buildStickerUrl(stickerId, formatType, size = 160) {
            const ext = FORMAT_EXTENSIONS[formatType] || "png";
            return `https://media.discordapp.net/stickers/${stickerId}.${ext}?size=${size}`;
        }

        // =============================================
        // Network helpers
        // =============================================

        async _downloadBlob(url) {
            const resp = await fetch(url);
            if (!resp.ok) throw new Error(`Download error: HTTP ${resp.status}`);
            return resp.blob();
        }

        // Try progressively smaller sizes until the image fits the limit
        async _downloadFitting(kind, id, formatType, sizeLimit) {
            for (const px of DOWNLOAD_SIZES) {
                const url = kind === "emoji"
                    ? this._buildEmojiUrl(id, px)
                    : this._buildStickerUrl(id, formatType, px);

                const blob = await this._downloadBlob(url);
                if (blob.size <= sizeLimit) return blob;
            }
            throw new Error(`${kind} exceeds the ${sizeLimit / 1024}KB size limit at all resolutions`);
        }

        _blobToDataUrl(blob) {
            return new Promise(resolve => {
                const reader = new FileReader();
                reader.onload = () => resolve(reader.result);
                reader.readAsDataURL(blob);
            });
        }

        // =============================================
        // Sticker info fetcher
        // =============================================

        async _loadStickerData(stickerId) {
            const cached = this.stickerStore.getStickerById(stickerId);
            if (cached) return cached;

            const { body } = await this.http.get({
                url: this.endpoints.Endpoints.STICKER(stickerId),
            });
            this.dispatcher.dispatch({ type: "STICKER_FETCH_SUCCESS", sticker: body });
            return body;
        }

        // =============================================
        // Core copy logic
        // =============================================

        async _copyEmojiToGuild(targetGuildId, emoji) {
            const blob = await this._downloadFitting("emoji", emoji.id, null, MAX_EMOJI_SIZE);
            const dataUrl = await this._blobToDataUrl(blob);
            const safeName = emoji.name.split("~")[0];

            if (this.emojiUploadFn) {
                return this.emojiUploadFn({ guildId: targetGuildId, name: safeName, image: dataUrl });
            }
            // Direct API fallback if the internal upload function isn't found
            await this.http.post({
                url: this.endpoints.Endpoints.GUILD_EMOJIS(targetGuildId),
                body: { name: safeName, image: dataUrl },
            });
        }

        async _copyStickerToGuild(targetGuildId, sticker) {
            const blob = await this._downloadFitting("sticker", sticker.id, sticker.format_type, MAX_STICKER_SIZE);

            const payload = new FormData();
            payload.append("name", sticker.name);
            payload.append("tags", sticker.tags || "star");
            payload.append("description", sticker.description || "");
            payload.append("file", blob);

            const { body } = await this.http.post({
                url: this.endpoints.Endpoints.GUILD_STICKER_PACKS(targetGuildId),
                body: payload,
            });

            this.dispatcher.dispatch({
                type: "GUILD_STICKERS_CREATE_SUCCESS",
                guildId: targetGuildId,
                sticker: { ...body, user: this.userStore.getCurrentUser() },
            });
        }

        async _doCopy(targetGuildId, item) {
            try {
                if (item.kind === "sticker") {
                    await this._copyStickerToGuild(targetGuildId, item);
                } else {
                    await this._copyEmojiToGuild(targetGuildId, item);
                }
                const server = this.guildStore.getGuild(targetGuildId);
                BdApi.UI.showToast(`Added "${item.name}" to ${server?.name || "server"}!`, { type: "success" });
            } catch (err) {
                console.error("[Cloner]", err);
                let detail = "Something went wrong (see console)";
                try { detail = JSON.parse(err.text).message; } catch {}
                BdApi.UI.showToast(`Copy failed: ${detail}`, { type: "error" });
            }
        }

        // =============================================
        // Server eligibility
        // =============================================

        _maxStickerSlots(guild) {
            const hasBonusSlots = guild.features?.has?.("MORE_STICKERS") && guild.premiumTier === 3;
            return hasBonusSlots ? 120 : (STICKER_CAP[guild.premiumTier] ?? 5);
        }

        _listAvailableServers(item) {
            const myId = this.userStore.getCurrentUser()?.id;
            const guilds = Object.values(this.guildStore.getGuilds());

            return guilds.filter(g => {
                // Check if we have permission to add expressions
                if (g.ownerId !== myId) {
                    const bits = this.permissionStore.getGuildPermissions({ id: g.id });
                    const required = this.permBits?.CREATE_GUILD_EXPRESSIONS;
                    if (!required || (bits & required) !== required) return false;
                }

                // Check remaining capacity
                if (item.kind === "sticker") {
                    const cap = this._maxStickerSlots(g);
                    const existing = this.stickerStore.getStickersByGuildId(g.id);
                    return !existing || existing.length < cap;
                }

                const cap = this.maxEmojiSlotsFn?.(g) ?? 50;
                const all = this.emojiStore.getGuildEmoji(g.id) ?? [];
                const used = all.filter(e => e.animated === item.isAnimated && !e.managed).length;
                return used < cap;
            }).sort((a, b) => a.name.localeCompare(b.name));
        }

        // =============================================
        // Server picker UI
        // =============================================

        _openServerPicker(item) {
            const self = this;
            const thumbUrl = item.kind === "emoji"
                ? this._buildEmojiUrl(item.id, 48)
                : this._buildStickerUrl(item.id, item.format_type, 100);

            const servers = this._listAvailableServers(item);

            // Root container
            const root = document.createElement("div");
            root.style.cssText = "padding:16px;max-height:420px;overflow-y:auto;";

            // Preview + title row
            const topRow = document.createElement("div");
            topRow.style.cssText = "display:flex;align-items:center;gap:10px;margin-bottom:14px;";

            const thumb = document.createElement("img");
            thumb.src = thumbUrl;
            thumb.width = 36;
            thumb.height = 36;
            thumb.style.borderRadius = "4px";

            const heading = document.createElement("span");
            heading.style.cssText = "font-size:16px;font-weight:600;color:var(--header-primary);";
            heading.textContent = `Copy "${item.name}"`;

            topRow.append(thumb, heading);
            root.appendChild(topRow);

            // Rename field
            const renameLabel = document.createElement("label");
            renameLabel.style.cssText = "display:block;margin-bottom:6px;font-size:12px;font-weight:700;color:var(--header-secondary);text-transform:uppercase;letter-spacing:0.02em;";
            renameLabel.textContent = "Rename (optional)";

            const renameField = document.createElement("input");
            renameField.type = "text";
            renameField.value = item.name;
            renameField.style.cssText = [
                "width:100%", "padding:10px 12px", "margin-bottom:16px", "border-radius:4px",
                "border:2px solid var(--deprecated-text-input-border, #444)", "background:var(--input-background, #1e1f22)",
                "color:var(--text-normal, #ddd)", "font-size:15px", "box-sizing:border-box",
                "outline:none", "transition:border-color 0.15s"
            ].join(";");

            renameField.addEventListener("focus", () => {
                renameField.style.borderColor = "var(--text-link, #00a8fc)";
            });
            renameField.addEventListener("blur", () => {
                renameField.style.borderColor = "var(--deprecated-text-input-border, #444)";
            });
            renameField.addEventListener("input", () => {
                item.name = renameField.value;
                const ok = item.kind === "emoji"
                    ? VALID_NAME.test(renameField.value)
                    : renameField.value.length >= 2 && renameField.value.length <= 30;
                renameField.style.borderColor = ok ? "var(--text-link, #00a8fc)" : "#ed4245";
            });

            root.append(renameLabel, renameField);

            // Server count label
            const countLabel = document.createElement("label");
            countLabel.style.cssText = "display:block;margin-bottom:10px;font-size:12px;font-weight:700;color:var(--header-secondary);text-transform:uppercase;letter-spacing:0.02em;";
            countLabel.textContent = `Pick a Server (${servers.length} eligible)`;
            root.appendChild(countLabel);

            // Server icon grid
            const grid = document.createElement("div");
            grid.style.cssText = "display:flex;flex-wrap:wrap;gap:12px;justify-content:center;padding:8px 0;";

            if (servers.length === 0) {
                const notice = document.createElement("span");
                notice.style.cssText = "color:var(--text-muted);font-size:14px;padding:24px 0;text-align:center;display:block;width:100%;";
                notice.textContent = "No servers available. You need Manage Expressions permission and free slots.";
                grid.appendChild(notice);
            }

            for (const srv of servers) {
                // Wrapper with name below
                const wrapper = document.createElement("div");
                wrapper.style.cssText = "display:flex;flex-direction:column;align-items:center;gap:4px;width:64px;cursor:pointer;";

                const circle = document.createElement("div");
                circle.title = srv.name;
                circle.style.cssText = [
                    "width:48px", "height:48px", "border-radius:50%", "overflow:hidden",
                    "display:flex", "align-items:center", "justify-content:center",
                    "background:var(--background-primary, #313338)", "transition:border-radius .15s, box-shadow .15s",
                    "font-size:14px", "font-weight:700", "color:var(--text-normal, #fff)", "user-select:none",
                    "border:2px solid var(--background-modifier-accent, #444)"
                ].join(";");

                wrapper.addEventListener("mouseenter", () => {
                    circle.style.borderRadius = "35%";
                    circle.style.boxShadow = "0 0 0 2px var(--text-link, #00a8fc)";
                    circle.style.borderColor = "var(--text-link, #00a8fc)";
                });
                wrapper.addEventListener("mouseleave", () => {
                    circle.style.borderRadius = "50%";
                    circle.style.boxShadow = "none";
                    circle.style.borderColor = "var(--background-modifier-accent, #444)";
                });

                if (srv.icon) {
                    const ico = document.createElement("img");
                    ico.src = `https://cdn.discordapp.com/icons/${srv.id}/${srv.icon}.webp?size=96`;
                    ico.alt = srv.name;
                    ico.style.cssText = "width:100%;height:100%;object-fit:cover;";
                    circle.appendChild(ico);
                } else {
                    // Generate initials with contrasting background
                    const initials = srv.name
                        .replace(/'s /g, " ")
                        .split(/\s+/)
                        .map(w => w[0] || "")
                        .join("")
                        .slice(0, 3)
                        .toUpperCase();
                    circle.textContent = initials;
                    circle.style.background = "var(--background-secondary-alt, #232428)";
                    circle.style.color = "#fff";
                    circle.style.fontSize = initials.length > 2 ? "12px" : "15px";
                }

                // Server name label below the icon
                const nameTag = document.createElement("span");
                nameTag.style.cssText = "font-size:10px;color:var(--text-muted);text-align:center;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;width:100%;";
                nameTag.textContent = srv.name;

                wrapper.append(circle, nameTag);

                wrapper.addEventListener("click", async () => {
                    if (item.kind === "emoji" && !VALID_NAME.test(item.name)) {
                        BdApi.UI.showToast("Invalid name. Must be 2-32 alphanumeric or underscore characters.", { type: "error" });
                        return;
                    }
                    if (item.kind === "sticker" && (item.name.length < 2 || item.name.length > 30)) {
                        BdApi.UI.showToast("Name must be between 2 and 30 characters.", { type: "error" });
                        return;
                    }
                    grid.style.opacity = "0.4";
                    grid.style.pointerEvents = "none";
                    await self._doCopy(srv.id, item);
                    grid.style.opacity = "1";
                    grid.style.pointerEvents = "auto";
                });

                grid.appendChild(wrapper);
            }

            root.appendChild(grid);

            BdApi.UI.showConfirmationModal(
                "Cloner",
                BdApi.React.createElement("div", {
                    ref: el => { if (el) el.appendChild(root); }
                }),
                { confirmText: "Done", cancelText: null, onConfirm: () => {} }
            );
        }

        // =============================================
        // Context menu injection (DOM-based)
        // =============================================

        _setupContextMenuInjection() {
            // Step 1: Listen for right-clicks and figure out what was clicked
            const onContextMenu = (e) => {
                const target = e.target;
                const info = this._identifyTarget(target);
                if (info) {
                    this._pendingTarget = info;
                } else {
                    this._pendingTarget = null;
                }
            };
            document.addEventListener("contextmenu", onContextMenu, true);
            this._cleanups.push(() => document.removeEventListener("contextmenu", onContextMenu, true));

            // Step 2: Watch for context menus appearing in the DOM and inject our button
            const observer = new MutationObserver((mutations) => {
                if (!this._pendingTarget) return;
                for (const mutation of mutations) {
                    for (const node of mutation.addedNodes) {
                        if (!(node instanceof HTMLElement)) continue;
                        // Discord context menus use role="menu"
                        const menu = node.querySelector?.('[role="menu"]') || (node.getAttribute?.("role") === "menu" ? node : null);
                        if (menu) {
                            this._injectButton(menu, this._pendingTarget);
                            this._pendingTarget = null;
                            return;
                        }
                    }
                }
            });
            observer.observe(document.body, { childList: true, subtree: true });
            this._cleanups.push(() => observer.disconnect());
        }

        // Figure out if the right-clicked element is an emoji or sticker
        _identifyTarget(el) {
            // Check the element and its parents
            const img = el.closest?.("img") || (el.tagName === "IMG" ? el : null);
            const src = img?.src || "";

            // Emoji in a message or reaction: URL contains /emojis/<id>
            const emojiMatch = src.match(/\/emojis\/(\d+)\./);
            if (emojiMatch) {
                const id = emojiMatch[1];
                // Try to get the name from the alt text or aria-label
                const name = img.alt?.replace(/^:/, "").replace(/:$/, "")
                    || el.closest?.("[aria-label]")?.getAttribute("aria-label")?.replace(/^:/, "").replace(/:$/, "")
                    || "Emoji";
                const isAnimated = src.includes(".gif") || src.includes("animated=true");
                return { kind: "emoji", id, name, isAnimated };
            }

            // Sticker in a message: URL contains /stickers/<id>
            const stickerMatch = src.match(/\/stickers\/(\d+)\./);
            if (stickerMatch) {
                return { kind: "sticker", id: stickerMatch[1] };
            }

            // Emoji/sticker in the expression picker (data attributes)
            const pickerItem = el.closest?.("[data-id]") || el;
            const dataset = pickerItem?.dataset;
            if (dataset?.id && dataset?.type === "emoji") {
                const childImg = pickerItem.querySelector("img");
                const isAnimated = childImg?.src ? (childImg.src.includes(".gif") || childImg.src.includes("animated=true")) : false;
                return { kind: "emoji", id: dataset.id, name: dataset.name || "Emoji", isAnimated };
            }
            if (dataset?.id && dataset?.type === "sticker") {
                // Skip lottie stickers
                if (pickerItem.querySelector(".lottieCanvas") || pickerItem.className?.includes("lottie")) return null;
                return { kind: "sticker", id: dataset.id };
            }

            return null;
        }

        // Inject our "Copy to Server" button into a Discord context menu
        _injectButton(menu, info) {
            const self = this;

            // Check if we already injected (avoid duplicates)
            if (menu.querySelector("#cloner-btn")) return;

            const existingItems = menu.querySelectorAll('[role="menuitem"]');
            if (existingItems.length === 0) return;
            const lastItem = existingItems[existingItems.length - 1];

            // Inject a one-time stylesheet for hover override
            const styleId = "cloner-menu-style";
            const existing = document.getElementById(styleId);
            if (existing) existing.remove();
            {
                const style = document.createElement("style");
                style.id = styleId;
                style.textContent = `
                    #cloner-btn[data-hovered="true"] {
                        background-color: rgba(255, 255, 255, 0.04) !important;
                        color: var(--interactive-active, #dcddde) !important;
                        border-radius: 4px !important;
                    }
                    #cloner-btn:not([data-hovered="true"]) {
                        background-color: transparent !important;
                        color: var(--interactive-normal) !important;
                    }
                    [data-cloner-suppress] [role="menuitem"]:not(#cloner-btn) {
                        background-color: transparent !important;
                        color: var(--interactive-normal) !important;
                    }
                `;
                document.head.appendChild(style);
            }

            // Clone the last item so we inherit the correct structure and positioning
            const btn = lastItem.cloneNode(true);
            btn.id = "cloner-btn";

            // Replace all inner text content with our label
            const labelEl = btn.querySelector('[class*="label"]') || btn.firstElementChild || btn;
            labelEl.textContent = info.kind === "emoji" ? "Copy Emoji to Server" : "Copy Sticker to Server";

            // Remove cloned icons (ID icon, link icon, etc.)
            btn.querySelectorAll('[class*="icon"], [class*="hint"], svg, img').forEach(el => el.remove());

            // On hover: force-suppress highlights on every other item using inline !important
            btn.addEventListener("mouseenter", () => {
                btn.setAttribute("data-hovered", "true");
                // Walk every element inside the menu and kill any highlight
                menu.querySelectorAll("*").forEach(el => {
                    if (el === btn || btn.contains(el)) return;
                    const bg = getComputedStyle(el).backgroundColor;
                    // If it has a non-transparent background, suppress it
                    if (bg && bg !== "transparent" && bg !== "rgba(0, 0, 0, 0)") {
                        el.dataset.clonerOldBg = bg;
                        el.style.setProperty("background-color", "transparent", "important");
                    }
                });
            });
            btn.addEventListener("mouseleave", () => {
                btn.removeAttribute("data-hovered");
                // Restore everything we suppressed
                menu.querySelectorAll("[data-cloner-old-bg]").forEach(el => {
                    el.style.removeProperty("background-color");
                    delete el.dataset.clonerOldBg;
                });
            });

            btn.addEventListener("click", async (e) => {
                e.stopPropagation();
                document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));

                try {
                    let item;
                    if (info.kind === "sticker") {
                        const data = await self._loadStickerData(info.id);
                        item = {
                            kind: "sticker",
                            id: data.id,
                            name: data.name,
                            tags: data.tags,
                            description: data.description,
                            format_type: data.format_type,
                        };
                    } else {
                        item = { ...info };
                    }
                    self._openServerPicker(item);
                } catch (err) {
                    console.error("[Cloner]", err);
                    BdApi.UI.showToast("Could not load item info", { type: "error" });
                }
            });

            // Insert right after the last menu item so it stays inside the menu's inner container
            lastItem.parentNode.insertBefore(btn, lastItem.nextSibling);
        }

        // =============================================
        // Utility methods
        // =============================================

        _checkIfAnimated(url) {
            try {
                const parsed = new URL(url);
                return parsed.pathname.endsWith(".gif") || parsed.searchParams.get("animated") === "true";
            } catch {
                return false;
            }
        }
    };
})();
