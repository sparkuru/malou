// ==UserScript==
// @name         Telegraph Auxiliary
// @namespace    http://tampermonkey.net/
// @version      0.2.0
// @description  telegraph 页面辅助脚本
// @author       wkyuu
// @match        https://telegra.ph/*
// @grant        GM_xmlhttpRequest
// @grant        GM_registerMenuCommand
// @connect      *
// @run-at       document-idle
// @noframes
// ==/UserScript==

(function () {
	'use strict';

	const PANEL_ID = 'telegraph-auxiliary';

	function sanitizeFilename(title) {
		let name = title.replace(/[\\/:*?"<>|\u0000-\u001f\u007f]/g, '_')
			.replace(/\s+/g, ' ').trim();
		// ZIP entry names also need to fit Windows paths and UTF-8 filesystem limits.
		const encoder = new TextEncoder();
		while (encoder.encode(name).length > 180) {
			name = Array.from(name).slice(0, -1).join('');
		}
		name = name.replace(/[. ]+$/, '') || 'telegraph';
		if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(name)) {
			name = `_${name}`;
		}
		return name;
	}

	function absoluteUrl(value, baseUrl, protocols = ['http:', 'https:']) {
		if (!value || !value.trim()) {
			return '';
		}
		try {
			const url = new URL(value.trim(), baseUrl);
			return protocols.includes(url.protocol) ? url.href : '';
		} catch {
			return '';
		}
	}

	function createPageContext(doc = document, win = window) {
		function query(selector, root = doc) {
			return root?.querySelector(selector) || null;
		}

		function queryAll(selector, root = doc) {
			return Array.from(root?.querySelectorAll(selector) || []);
		}

		function getArticle() {
			return query('#_tl_editor') || query('.tl_article_content');
		}

		function getHeader() {
			return query('.tl_article_header');
		}

		function getMetadata() {
			const article = getArticle();
			const title = (query('h1', getHeader())?.textContent || query('h1', article)?.textContent
				|| doc.title.replace(/\s*[–—-]\s*Telegraph\s*$/i, '')).trim() || 'telegraph';
			const time = query('meta[property="article:published_time"], meta[name="article:published_time"]')?.content
				|| query('.tl_article_header time, time')?.getAttribute('datetime')
				|| query('.tl_article_header time, time')?.textContent || '';
			const author = query('meta[property="article:author"]')?.content
				|| query('[rel="author"], address a', getHeader())?.textContent
				|| query('address', article)?.textContent || '';
			return { title, time: time.trim(), author: author.trim(), url: win.location.href };
		}

		function getImages(root = getArticle()) {
			return queryAll('img', root).map((node, index) => ({
				node, index: index + 1,
				url: absoluteUrl(node.getAttribute('src') || node.getAttribute('data-src'), win.location.href)
			}));
		}

		function snapshot() {
			const article = getArticle();
			if (!article || (!article.textContent.trim() && !query('img, iframe, video, audio', article))) {
				throw new Error('未找到 Telegraph 正文，请在已发布的文章页面使用。');
			}
			return { ...getMetadata(), content: article.cloneNode(true) };
		}

		return { document: doc, window: win, query, queryAll, getArticle, getHeader, getMetadata, getImages, snapshot };
	}

	function abortError() {
		return new DOMException('已取消下载', 'AbortError');
	}

	function requestBinary(url, signal, timeout = 30000) {
		return new Promise((resolve, reject) => {
			if (signal.aborted) {
				reject(abortError());
				return;
			}
			let request;
			let settled = false;
			const finish = (callback, value) => {
				if (settled) return;
				settled = true;
				signal.removeEventListener('abort', cancel);
				callback(value);
			};
			const cancel = () => {
				finish(reject, abortError());
				request?.abort();
			};
			signal.addEventListener('abort', cancel, { once: true });
			try {
				request = GM_xmlhttpRequest({
					method: 'GET', url, responseType: 'arraybuffer', timeout,
					onload: response => {
						if (response.status < 200 || response.status >= 300) {
							finish(reject, new Error(`HTTP ${response.status}`));
							return;
						}
						const data = response.response;
						const type = (response.responseHeaders?.match(/^content-type:\s*([^;\r\n]+)/im)?.[1] || '').trim().toLowerCase();
						if (!data || !data.byteLength) {
							finish(reject, new Error('资源响应为空'));
						} else {
							finish(resolve, { data, type });
						}
					},
					onerror: () => finish(reject, new Error('网络错误或资源访问未获授权')),
					ontimeout: () => finish(reject, new Error('下载超时')),
					onabort: () => finish(reject, abortError())
				});
			} catch (error) {
				finish(reject, error);
			}
		});
	}

	function delay(milliseconds, signal) {
		return new Promise((resolve, reject) => {
			if (signal.aborted) { reject(abortError()); return; }
			const cancel = () => { window.clearTimeout(timer); reject(abortError()); };
			const timer = window.setTimeout(() => {
				signal.removeEventListener('abort', cancel);
				resolve();
			}, milliseconds);
			signal.addEventListener('abort', cancel, { once: true });
		});
	}

	// Keep archive creation independent of userscript-manager download and ZIP APIs.
	const CRC32_TABLE = (() => {
		const table = new Uint32Array(256);
		for (let index = 0; index < table.length; index++) {
			let value = index;
			for (let bit = 0; bit < 8; bit++) {
				value = value & 1 ? (value >>> 1) ^ 0xedb88320 : value >>> 1;
			}
			table[index] = value >>> 0;
		}
		return table;
	})();

	function asBytes(data) {
		if (Object.prototype.toString.call(data) === '[object ArrayBuffer]') {
			return new Uint8Array(data);
		}
		if (ArrayBuffer.isView(data)) {
			return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
		}
		if (typeof data === 'string') return new TextEncoder().encode(data);
		throw new TypeError('ZIP 文件数据类型不支持');
	}

	function zipDosDate(date = new Date()) {
		const year = Math.min(2107, Math.max(1980, date.getFullYear()));
		return {
			time: (date.getHours() << 11) | (date.getMinutes() << 5) | Math.floor(date.getSeconds() / 2),
			date: ((year - 1980) << 9) | ((date.getMonth() + 1) << 5) | date.getDate()
		};
	}

	function createLocalHeader(name, checksum, size, timestamp) {
		const header = new Uint8Array(30 + name.length);
		const view = new DataView(header.buffer);
		view.setUint32(0, 0x04034b50, true);
		view.setUint16(4, 20, true);
		view.setUint16(6, 0x0800, true);
		view.setUint16(8, 0, true);
		view.setUint16(10, timestamp.time, true);
		view.setUint16(12, timestamp.date, true);
		view.setUint32(14, checksum, true);
		view.setUint32(18, size, true);
		view.setUint32(22, size, true);
		view.setUint16(26, name.length, true);
		view.setUint16(28, 0, true);
		header.set(name, 30);
		return header;
	}

	function createCentralHeader(name, checksum, size, offset, timestamp) {
		const header = new Uint8Array(46 + name.length);
		const view = new DataView(header.buffer);
		view.setUint32(0, 0x02014b50, true);
		view.setUint16(4, 20, true);
		view.setUint16(6, 20, true);
		view.setUint16(8, 0x0800, true);
		view.setUint16(10, 0, true);
		view.setUint16(12, timestamp.time, true);
		view.setUint16(14, timestamp.date, true);
		view.setUint32(16, checksum, true);
		view.setUint32(20, size, true);
		view.setUint32(24, size, true);
		view.setUint16(28, name.length, true);
		view.setUint16(30, 0, true);
		view.setUint16(32, 0, true);
		view.setUint16(34, 0, true);
		view.setUint16(36, 0, true);
		view.setUint32(38, 0, true);
		view.setUint32(42, offset, true);
		header.set(name, 46);
		return header;
	}

	function createEndOfCentralDirectory(entryCount, directorySize, directoryOffset) {
		const end = new Uint8Array(22);
		const view = new DataView(end.buffer);
		view.setUint32(0, 0x06054b50, true);
		view.setUint16(4, 0, true);
		view.setUint16(6, 0, true);
		view.setUint16(8, entryCount, true);
		view.setUint16(10, entryCount, true);
		view.setUint32(12, directorySize, true);
		view.setUint32(16, directoryOffset, true);
		view.setUint16(20, 0, true);
		return end;
	}

	async function checksum32(data, signal) {
		const bytes = asBytes(data);
		let checksum = 0xffffffff;
		const chunkSize = 1024 * 1024;
		for (let start = 0; start < bytes.length; start += chunkSize) {
			const end = Math.min(bytes.length, start + chunkSize);
			for (let index = start; index < end; index++) {
				checksum = CRC32_TABLE[(checksum ^ bytes[index]) & 0xff] ^ (checksum >>> 8);
			}
			if (signal.aborted) throw abortError();
			if (end < bytes.length) await delay(0, signal);
		}
		return (checksum ^ 0xffffffff) >>> 0;
	}

	async function generateStoreZip(files, folderName, signal, onProgress) {
		if (files.length > 0xffff) throw new Error('ZIP 文件数量超过上限');
		const encoder = new TextEncoder();
		const timestamp = zipDosDate();
		const localParts = [];
		const centralParts = [];
		let offset = 0;

		for (let index = 0; index < files.length; index++) {
			if (signal.aborted) throw abortError();
			await delay(0, signal);
			const file = files[index];
			const data = asBytes(file.data);
			if (data.byteLength > 0xffffffff || offset > 0xffffffff) {
				throw new Error('ZIP 文件超过 4 GiB 限制');
			}
			const name = encoder.encode(`${folderName}/${file.name}`);
			const checksum = await checksum32(data, signal);
			const local = createLocalHeader(name, checksum, data.byteLength, timestamp);
			localParts.push(local, data);
			centralParts.push({ name, checksum, size: data.byteLength, offset });
			offset += local.byteLength + data.byteLength;
			onProgress?.({ completed: index + 1, total: files.length, name: file.name });
		}

		const directoryOffset = offset;
		for (const entry of centralParts) {
			const central = createCentralHeader(entry.name, entry.checksum, entry.size, entry.offset, timestamp);
			localParts.push(central);
			offset += central.byteLength;
		}
		const directorySize = offset - directoryOffset;
		if (directorySize > 0xffffffff || directoryOffset > 0xffffffff) {
			throw new Error('ZIP 目录超过 4 GiB 限制');
		}
		localParts.push(createEndOfCentralDirectory(files.length, directorySize, directoryOffset));
		return new Blob(localParts, { type: 'application/zip' });
	}

	function createToolbar() {
		const FAB_SIZE = 52;
		const EDGE_GAP = 16;
		const DRAG_THRESHOLD = 6;
		const POSITION_KEY = `${PANEL_ID}:position`;
		const panel = document.createElement('div');
		panel.id = PANEL_ID;
		const shadow = panel.attachShadow({ mode: 'open' });
		shadow.innerHTML = `<style>
			:host { position: fixed; left: 0; top: 0; width: ${FAB_SIZE}px; height: ${FAB_SIZE}px;
				z-index: 2147483647; display: block; contain: layout style; }
			.surface { position: relative; width: ${FAB_SIZE}px; height: ${FAB_SIZE}px;
				color: #111827; font: 14px/1.5 system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; }
			.menu { position: absolute; z-index: 1; box-sizing: border-box; width: fit-content; min-width: 0;
				max-width: min(310px, calc(100vw - 32px));
				max-height: min(70vh, calc(100vh - 32px)); overflow: visible; overscroll-behavior: contain;
				padding: 0; background: transparent; color: #27364a;
				border: 0; border-radius: 0; box-shadow: none; backdrop-filter: none;
				transform-origin: bottom right; animation: menu-in 180ms ease-out both; }
			.menu[data-placement="top-left"] { bottom: calc(100% + 8px); left: 0; transform-origin: bottom left; }
			.menu[data-placement="top-right"] { bottom: calc(100% + 8px); right: 0; transform-origin: bottom right; }
			.menu[data-placement="bottom-left"] { top: calc(100% + 8px); left: 0; transform-origin: top left; }
			.menu[data-placement="bottom-right"] { top: calc(100% + 8px); right: 0; transform-origin: top right; }
			.menu[data-placement="top-left"] .action-row, .menu[data-placement="bottom-left"] .action-row { flex-direction: row-reverse; }
			.menu[data-placement="top-left"] .status, .menu[data-placement="bottom-left"] .status { align-self: flex-start; }
			section { display: flex; flex-direction: column; align-items: flex-end; gap: 8px; }
			.title { position: absolute; width: 1px; height: 1px; padding: 0; margin: -1px; overflow: hidden;
				clip: rect(0, 0, 0, 0); white-space: nowrap; border: 0; }
			.actions { display: flex; flex-direction: column; align-items: flex-end; gap: 8px; }
			.action-row { display: flex; align-items: center; justify-content: flex-end; gap: 12px; }
			.action-row:has(> [hidden]) { display: none; }
			.action-label, .status { box-sizing: border-box; max-width: min(250px, calc(100vw - 88px));
				padding: 7px 14px; border: 1px solid #61759b; border-radius: 999px;
				background: rgba(250, 253, 252, .96); color: #2b3a4d;
				box-shadow: 0 5px 14px rgba(56, 70, 86, .1); font-size: 15px; line-height: 1.35;
				white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
			.actions button, .actions a { display: grid; place-items: center; flex: 0 0 auto; width: 48px; height: 48px;
				box-sizing: border-box; padding: 0; border: 1px solid #61759b; border-radius: 50%; cursor: pointer;
				background: rgba(247, 251, 250, .98); color: #2e3d4f; font: inherit;
				box-shadow: 0 5px 14px rgba(56, 70, 86, .13); text-decoration: none;
				font-size: 0; transition: background 180ms ease, color 180ms ease, transform 180ms ease, box-shadow 180ms ease; }
			.actions button::before, .actions a::before { content: attr(data-icon); font-size: 27px; font-weight: 300; line-height: 1; }
			.actions button:hover, .actions a:hover { background: #eef7f4; color: #277d78; transform: translateY(-1px); }
			.actions button:disabled { opacity: .55; cursor: wait; transform: none; }
			.secondary { background: rgba(247, 251, 250, .98) !important; color: #2e3d4f !important; box-shadow: 0 5px 14px rgba(56, 70, 86, .13) !important; }
			.status { align-self: flex-end; margin: 0; color: #5e7089; font-size: 12px; }
			.fab-toggle { position: absolute; inset: 0; z-index: 2; display: grid; place-items: center; width: ${FAB_SIZE}px; height: ${FAB_SIZE}px;
				padding: 0; border: 1px solid rgba(255, 255, 255, .44); border-radius: 50%; cursor: grab;
				background: rgba(239, 247, 245, .98); color: #2e7d78;
				border-color: #61759b; box-shadow: 0 7px 18px rgba(56, 70, 86, .18);
				font: inherit; touch-action: none; user-select: none; transition: transform 180ms ease, box-shadow 180ms ease; }
			.fab-toggle:hover { transform: translateY(-1px); background: #e8f4f1; box-shadow: 0 10px 22px rgba(56, 70, 86, .22); }
			.fab-toggle:active { transform: scale(.94); }
			.fab-toggle:focus-visible, .actions button:focus-visible, a:focus-visible { outline: 3px solid #4caaa2; outline-offset: 3px; }
			.fab-icon { display: block; color: #2e7d78; font-size: 28px; font-weight: 300; line-height: 1; transform: translateY(-1px); transition: transform 180ms ease; }
			:host([data-expanded]) .fab-icon { transform: rotate(45deg) translateY(-1px); }
			:host([data-dragging]) .fab-toggle { cursor: grabbing; transform: scale(1.06); box-shadow: 0 12px 24px rgba(56, 70, 86, .25); }
			[hidden] { display: none !important; }
			@keyframes menu-in { from { opacity: 0; transform: scale(.96) translateY(4px); } to { opacity: 1; transform: scale(1) translateY(0); } }
			@media (prefers-reduced-motion: reduce) {
				*, *::before, *::after { animation-duration: .01ms !important; animation-iteration-count: 1 !important; transition-duration: .01ms !important; }
			}

			/* The menu opens from the dot; the host itself stays only as large as the dot. */
		</style><div class="surface">
			<div class="menu" id="${PANEL_ID}-menu" role="group" aria-label="页面归档工具" hidden></div>
			<button class="fab-toggle" type="button" aria-expanded="false" aria-controls="${PANEL_ID}-menu"
				aria-label="打开页面归档工具" title="页面归档"><span class="fab-icon" aria-hidden="true">+</span></button>
		</div>`;
		document.body.append(panel);
		const menu = shadow.querySelector('.menu');
		const toggle = shadow.querySelector('.fab-toggle');
		let expanded = false;
		let position = null;
		let pointerState = null;
		let suppressClick = false;
		let placementFrame = 0;
		let menuObserver = null;

		function clampPosition(left, top) {
			const maxLeft = Math.max(EDGE_GAP, window.innerWidth - FAB_SIZE - EDGE_GAP);
			const maxTop = Math.max(EDGE_GAP, window.innerHeight - FAB_SIZE - EDGE_GAP);
			return {
				left: Math.min(maxLeft, Math.max(EDGE_GAP, Number.isFinite(left) ? left : maxLeft)),
				top: Math.min(maxTop, Math.max(EDGE_GAP, Number.isFinite(top) ? top : maxTop))
			};
		}

		function defaultPosition() {
			return clampPosition(window.innerWidth - FAB_SIZE - EDGE_GAP, window.innerHeight - FAB_SIZE - EDGE_GAP);
		}

		function readPosition() {
			try {
				const saved = JSON.parse(window.localStorage.getItem(POSITION_KEY) || 'null');
				if (saved && Number.isFinite(saved.left) && Number.isFinite(saved.top)) {
					return clampPosition(saved.left, saved.top);
				}
			} catch {
				// Storage can be unavailable in private browsing or a restricted userscript context.
			}
			return defaultPosition();
		}

		function persistPosition() {
			try {
				window.localStorage.setItem(POSITION_KEY, JSON.stringify(position));
			} catch {
				// Position memory is an enhancement; the toolbar remains usable without it.
			}
		}

		function applyPosition(next, { persist = false } = {}) {
			position = clampPosition(next.left, next.top);
			panel.style.left = `${position.left}px`;
			panel.style.top = `${position.top}px`;
			if (persist) persistPosition();
		}

		function updatePlacement() {
			if (!expanded) return;
			const toggleRect = toggle.getBoundingClientRect();
			const menuRect = menu.getBoundingClientRect();
			const menuWidth = menuRect.width || Math.min(310, window.innerWidth - EDGE_GAP * 2);
			const menuHeight = menuRect.height || 240;
			const spaceAbove = toggleRect.top - EDGE_GAP;
			const spaceBelow = window.innerHeight - toggleRect.bottom - EDGE_GAP;
			let vertical = spaceBelow >= menuHeight || spaceBelow >= spaceAbove ? 'bottom' : 'top';
			if (vertical === 'bottom' && spaceBelow < menuHeight && spaceAbove >= menuHeight) vertical = 'top';
			if (vertical === 'top' && spaceAbove < menuHeight && spaceBelow >= menuHeight) vertical = 'bottom';
			const canAlignLeft = toggleRect.left + menuWidth <= window.innerWidth - EDGE_GAP;
			const canAlignRight = toggleRect.right - menuWidth >= EDGE_GAP;
			const horizontal = canAlignRight ? 'right' : canAlignLeft ? 'left'
				: toggleRect.left <= window.innerWidth / 2 ? 'left' : 'right';
			menu.dataset.placement = `${vertical}-${horizontal}`;
		}

		function schedulePlacement() {
			if (!expanded || placementFrame) return;
			placementFrame = window.requestAnimationFrame(() => {
				placementFrame = 0;
				updatePlacement();
			});
		}

		function setExpanded(value, { focus = false } = {}) {
			expanded = Boolean(value);
			panel.toggleAttribute('data-expanded', expanded);
			toggle.setAttribute('aria-expanded', String(expanded));
			toggle.setAttribute('aria-label', expanded ? '关闭页面归档工具' : '打开页面归档工具');
			menu.hidden = !expanded;
			if (expanded) {
				menu.dataset.placement = 'top-right';
				schedulePlacement();
				if (focus) window.setTimeout(() => menu.querySelector('button, a')?.focus(), 0);
			} else if (focus) {
				toggle.focus();
			}
		}

		function onPointerDown(event) {
			if (event.pointerType === 'mouse' && event.button !== 0) return;
			pointerState = {
				id: event.pointerId, x: event.clientX, y: event.clientY,
				left: position.left, top: position.top, dragging: false
			};
			toggle.setPointerCapture?.(event.pointerId);
		}

		function onPointerMove(event) {
			if (!pointerState || event.pointerId !== pointerState.id) return;
			const deltaX = event.clientX - pointerState.x;
			const deltaY = event.clientY - pointerState.y;
			if (!pointerState.dragging && Math.hypot(deltaX, deltaY) >= DRAG_THRESHOLD) {
				pointerState.dragging = true;
				suppressClick = true;
				panel.toggleAttribute('data-dragging', true);
				setExpanded(false);
			}
			if (!pointerState.dragging) return;
			event.preventDefault();
			applyPosition({ left: pointerState.left + deltaX, top: pointerState.top + deltaY });
		}

		function onPointerEnd(event) {
			if (!pointerState || event.pointerId !== pointerState.id) return;
			const wasDragging = pointerState.dragging;
			pointerState = null;
			panel.removeAttribute('data-dragging');
			try { toggle.releasePointerCapture?.(event.pointerId); } catch { /* already released */ }
			if (wasDragging) {
				persistPosition();
				window.setTimeout(() => { suppressClick = false; }, 0);
			}
		}

		function onToggleClick(event) {
			if (suppressClick) {
				event.preventDefault();
				return;
			}
			setExpanded(!expanded, { focus: event.detail === 0 && !expanded });
		}

		function onDocumentPointerDown(event) {
			if (expanded && !event.composedPath().includes(panel)) setExpanded(false);
		}

		function onKeyDown(event) {
			if (event.key === 'Escape' && expanded) {
				event.preventDefault();
				setExpanded(false, { focus: true });
			}
		}

		function onViewportChange() {
			applyPosition(position);
			schedulePlacement();
		}

		position = readPosition();
		applyPosition(position);
		toggle.addEventListener('pointerdown', onPointerDown);
		toggle.addEventListener('pointermove', onPointerMove);
		toggle.addEventListener('pointerup', onPointerEnd);
		toggle.addEventListener('pointercancel', onPointerEnd);
		toggle.addEventListener('click', onToggleClick);
		document.addEventListener('pointerdown', onDocumentPointerDown, true);
		document.addEventListener('keydown', onKeyDown, true);
		window.addEventListener('resize', onViewportChange, { passive: true });
		window.visualViewport?.addEventListener('resize', onViewportChange, { passive: true });
		window.visualViewport?.addEventListener('scroll', onViewportChange, { passive: true });
		if (typeof window.ResizeObserver === 'function') {
			menuObserver = new window.ResizeObserver(schedulePlacement);
			menuObserver.observe(menu);
		}

		function addSection(feature) {
			const section = document.createElement('section');
			section.dataset.feature = feature.id;
			const title = document.createElement('strong');
			title.className = 'title';
			title.textContent = feature.title;
			const actions = document.createElement('div');
			actions.className = 'actions';
			const status = document.createElement('div');
			status.className = 'status';
			status.setAttribute('role', 'status');
			status.setAttribute('aria-live', 'polite');
			status.hidden = true;
			section.append(title, actions, status);
			menu.append(section);

			function createActionRow(label) {
				const row = document.createElement('div');
				row.className = 'action-row';
				const caption = document.createElement('span');
				caption.className = 'action-label';
				caption.textContent = label;
				row.append(caption);
				actions.append(row);
				return row;
			}

			function getActionIcon(label, className) {
				if (className.split(/\s+/).includes('cancel')) return '×';
				if (className.split(/\s+/).includes('save') || /下载|保存/.test(label)) return '↓';
				return '•';
			}

			return {
				addButton(label, onClick, { className = '', hidden = false } = {}) {
					const row = createActionRow(label);
					const button = document.createElement('button');
					button.type = 'button';
					button.textContent = '';
					button.className = className;
					button.dataset.icon = getActionIcon(label, className);
					button.setAttribute('aria-label', label);
					button.hidden = hidden;
					button.addEventListener('click', onClick);
					row.append(button);
					return button;
				},
				addLink(label, { className = '', hidden = false } = {}) {
					const row = createActionRow(label);
					const link = document.createElement('a');
					link.textContent = '';
					link.className = className;
					link.dataset.icon = getActionIcon(label, className);
					link.setAttribute('aria-label', label);
					link.hidden = hidden;
					row.append(link);
					return link;
				},
				setStatus(text) {
					status.textContent = text;
					status.hidden = !text;
				}
			};
		}

		return {
			addSection,
			setExpanded,
			destroy() {
				if (placementFrame) window.cancelAnimationFrame(placementFrame);
				menuObserver?.disconnect();
				document.removeEventListener('pointerdown', onDocumentPointerDown, true);
				document.removeEventListener('keydown', onKeyDown, true);
				window.removeEventListener('resize', onViewportChange);
				window.visualViewport?.removeEventListener('resize', onViewportChange);
				window.visualViewport?.removeEventListener('scroll', onViewportChange);
				panel.remove();
			}
		};
	}

	const PageArchiveFeature = {
		id: 'page-archive',
		title: '页面归档',
		isAvailable: context => Boolean(context.page.getArticle()),
		mount(context, section) {
			const CONCURRENCY = 3;
			const RETRIES = 3;
			const REQUEST_TIMEOUT = 30000;
			const MIME_EXTENSIONS = {
				'image/jpeg': 'jpg', 'image/jpg': 'jpg', 'image/png': 'png',
				'image/webp': 'webp', 'image/gif': 'gif', 'image/bmp': 'bmp',
				'image/avif': 'avif', 'image/svg+xml': 'svg', 'image/tiff': 'tiff',
				'image/x-icon': 'ico'
			};
			const CONTENT_TAGS = new Set([
				'P', 'BR', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'ADDRESS', 'A',
				'B', 'STRONG', 'I', 'EM', 'U', 'S', 'DEL', 'BLOCKQUOTE', 'PRE', 'CODE',
				'UL', 'OL', 'LI', 'HR', 'FIGURE', 'FIGCAPTION', 'IMG', 'DIV', 'SPAN'
			]);
			const OFFLINE_STYLE = `
				body { margin: 32px auto; padding: 0 20px; max-width: 860px; color: #222;
					font: 18px/1.7 Georgia, "Noto Serif CJK SC", serif; overflow-wrap: anywhere; }
				h1 { font-size: 32px; line-height: 1.3; } a { color: #2677a8; }
				.archive-meta, figcaption { color: #666; font: 14px/1.6 sans-serif; }
				img { display: block; max-width: 100%; height: auto; margin: 16px auto; }
				figure { margin: 24px 0; } blockquote { border-left: 3px solid #ddd; padding-left: 20px; }
				pre { white-space: pre-wrap; background: #f5f5f5; padding: 16px; }
				.archive-missing { color: #a33; border: 1px dashed #c99; padding: 12px; }
			`;
			let activeController = null;
			let archiveUrl = null;
			let archiveSummary = '';
			const setStatus = section.setStatus;

			function captureArchive() {
				const snapshot = context.page.snapshot();
				return {
					...snapshot, savedAt: new Date().toISOString(),
					images: context.page.getImages(snapshot.content).map(image => ({ ...image, file: null, error: null }))
				};
			}

			async function downloadImage(url, signal) {
				if (!url) throw new Error('图片地址为空或不支持');
				for (let attempt = 1; attempt <= RETRIES; attempt++) {
					try {
						const response = await context.resources.requestBinary(url, signal, REQUEST_TIMEOUT);
						const { type } = response;
						if (type && !type.startsWith('image/') && type !== 'application/octet-stream' && type !== 'binary/octet-stream') {
							throw new Error(`响应不是图片：${type}`);
						}
						return response;
					} catch (error) {
						if (signal.aborted || error.name === 'AbortError' || attempt === RETRIES) throw error;
						await context.resources.delay(1000 * attempt, signal);
					}
				}
			}

			function imageExtension(type, url, data) {
				if (MIME_EXTENSIONS[type]) return MIME_EXTENSIONS[type];
				const bytes = new Uint8Array(data);
				if (bytes[0] === 0xff && bytes[1] === 0xd8) return 'jpg';
				if (bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return 'png';
				const signature = String.fromCharCode(...bytes.slice(0, 12));
				if (/^GIF8[79]a/.test(signature)) return 'gif';
				if (signature.startsWith('RIFF') && signature.slice(8) === 'WEBP') return 'webp';
				return new URL(url).pathname.match(/\.(jpg|jpeg|png|webp|gif|bmp|avif|svg|tiff?|ico)$/i)?.[1].toLowerCase() || 'img';
			}

			async function downloadImages(page, files, signal) {
				let nextIndex = 0;
				let completed = 0;
				const width = Math.max(4, String(page.images.length).length);
				async function worker() {
					while (nextIndex < page.images.length) {
						if (signal.aborted) throw abortError();
						const image = page.images[nextIndex++];
						try {
							const { data, type } = await downloadImage(image.url, signal);
							if (signal.aborted) throw abortError();
							image.file = `${String(image.index).padStart(width, '0')}.${imageExtension(type, image.url, data)}`;
							files.push({ name: image.file, data });
						} catch (error) {
							if (signal.aborted || error.name === 'AbortError') throw error;
							image.error = error.message || String(error);
						}
						completed++;
						setStatus(`下载图片 ${completed}/${page.images.length}`);
					}
				}
				await Promise.all(Array.from({ length: Math.min(CONCURRENCY, page.images.length) }, worker));
			}

			function createOfflineHtml(page) {
				const offline = context.page.document.implementation.createHTMLDocument(page.title);
				offline.documentElement.lang = context.page.document.documentElement.lang || 'zh-CN';
				const charset = offline.createElement('meta');
				charset.setAttribute('charset', 'utf-8');
				offline.head.prepend(charset);
				const viewport = offline.createElement('meta');
				viewport.name = 'viewport';
				viewport.content = 'width=device-width, initial-scale=1';
				offline.head.append(viewport);
				const style = offline.createElement('style');
				style.textContent = OFFLINE_STYLE;
				offline.head.append(style);
				const heading = offline.createElement('h1');
				heading.textContent = page.title;
				const metadata = offline.createElement('p');
				metadata.className = 'archive-meta';
				metadata.textContent = [page.author, page.time].filter(Boolean).join(' · ');
				const source = offline.createElement('a');
				source.href = page.url;
				source.textContent = '原文链接';
				metadata.append(offline.createElement('br'), source);
				offline.body.append(heading, metadata);
				const imageMap = new Map(page.images.map(image => [image.node, image]));

				// Rebuild only article elements so editor controls, scripts and remote embeds stay out of the archive.
				function appendContent(node, parent) {
					if (node.nodeType === Node.TEXT_NODE) {
						parent.append(offline.createTextNode(node.textContent));
						return;
					}
					if (node.nodeType !== Node.ELEMENT_NODE) return;
					if (['SCRIPT', 'STYLE', 'LINK', 'META', 'OBJECT', 'FORM', 'INPUT', 'BUTTON'].includes(node.tagName)) return;
					if (['IFRAME', 'VIDEO', 'AUDIO'].includes(node.tagName)) {
						const url = context.resources.resolveUrl(node.getAttribute('src') || node.querySelector('source')?.getAttribute('src'), page.url);
						const link = offline.createElement(url ? 'a' : 'p');
						if (url) link.href = url;
						link.textContent = '嵌入内容（需联网查看）';
						parent.append(link);
						return;
					}
					if (!CONTENT_TAGS.has(node.tagName)) {
						for (const child of node.childNodes) appendContent(child, parent);
						return;
					}
					const element = offline.createElement(node.tagName.toLowerCase());
					if (node.tagName === 'IMG') {
						const image = imageMap.get(node);
						if (!image?.file) {
							const missing = offline.createElement('span');
							missing.className = 'archive-missing';
							missing.textContent = `图片 ${image?.index || ''} 未保存：${image?.error || '地址不可用'} `;
							if (image?.url) {
								const link = offline.createElement('a');
								link.href = image.url;
								link.textContent = '原图链接';
								missing.append(link);
							}
							parent.append(missing);
							return;
						}
						element.setAttribute('src', image.file);
						element.alt = node.getAttribute('alt') || `图片 ${image.index}`;
					} else if (node.tagName === 'A') {
						const href = node.getAttribute('href') || '';
						const url = href.startsWith('#') ? href : context.resources.resolveUrl(href, page.url, ['http:', 'https:', 'mailto:', 'tel:']);
						if (url) element.setAttribute('href', url);
					}
					if (node.id) element.id = node.id;
					if (['ltr', 'rtl', 'auto'].includes(node.getAttribute('dir'))) element.dir = node.getAttribute('dir');
					for (const child of node.childNodes) appendContent(child, element);
					parent.append(element);
				}
				const content = offline.createElement('article');
				for (const node of page.content.childNodes) {
					if (node.nodeType === Node.ELEMENT_NODE && (node.tagName === 'ADDRESS'
						|| node.tagName === 'H1' && node.textContent.trim() === page.title)) continue;
					appendContent(node, content);
				}
				offline.body.append(content);
				return `<!DOCTYPE html>\n${offline.documentElement.outerHTML}`;
			}

			function writeMetadata(page, files) {
				const failures = page.images.filter(image => image.error);
				const readme = [
					`url: ${page.url}`, `title: ${page.title}`, `time: ${page.time}`,
					`author: ${page.author}`, `saved_at: ${page.savedAt}`,
					`images: ${page.images.length}`, `downloaded: ${page.images.length - failures.length}`,
					`failed: ${failures.length}`, '',
					'解压后打开 index.html 阅读；图片按正文出现顺序编号。',
					'仅保存当前页的正文和图片；文章链接、视频与嵌入内容需联网查看。'
				].join('\n');
				files.push({ name: 'readme.txt', data: `${readme}\n` });
				files.push({
					name: 'manifest.json', data: JSON.stringify({
						url: page.url, title: page.title, time: page.time, author: page.author,
						savedAt: page.savedAt,
						images: page.images.map(({ index, url, file, error }) => ({ index, url, file, error }))
					}, null, 2)
				});
				if (failures.length) {
					files.push({
						name: 'failed-images.txt', data: failures.map(image =>
							`${image.index}\t${image.url || '(无有效地址)'}\t${image.error}`).join('\n') + '\n'
					});
				}
				files.push({ name: 'index.html', data: createOfflineHtml(page) });
			}

			function releaseArchive() {
				if (archiveUrl) URL.revokeObjectURL(archiveUrl);
				archiveUrl = null;
				archiveSummary = '';
				ui.save.hidden = true;
				ui.save.removeAttribute('href');
			}

			function saveArchiveManually(event) {
				event.preventDefault();
				if (!archiveUrl) return;
				// Keep the fallback in the click handler so it retains the user's activation.
				const link = context.page.document.createElement('a');
				link.href = archiveUrl;
				link.download = ui.save.download;
				link.hidden = true;
				context.page.document.body.append(link);
				link.click();
				link.remove();
				setStatus(`已请求浏览器保存 ZIP，请检查下载列表或保存对话框。${archiveSummary}`);
			}

			async function saveCurrentPage() {
				if (activeController) return;
				const controller = new AbortController();
				activeController = controller;
				ui.download.disabled = true;
				ui.cancel.hidden = false;
				releaseArchive();
				try {
					const page = captureArchive();
					const name = context.files.sanitizeFilename(page.title);
					const files = [];
					setStatus(`下载图片 0/${page.images.length}`);
					await downloadImages(page, files, controller.signal);
					if (controller.signal.aborted) throw abortError();
					setStatus('图片下载完成，正在整理归档');
					writeMetadata(page, files);
					setStatus('正在生成 ZIP');
					const blob = await generateStoreZip(files, name, controller.signal, progress => {
						setStatus(`正在生成 ZIP ${progress.completed}/${progress.total}`);
					});
					if (controller.signal.aborted) throw abortError();
					archiveUrl = URL.createObjectURL(blob);
					ui.save.href = archiveUrl;
					ui.save.download = `${name}.zip`;
					ui.save.hidden = false;
					const failures = page.images.filter(image => image.error).length;
					archiveSummary = failures
						? `${failures}/${page.images.length} 张图片未能归档，详见包内清单。`
						: `包内包含 ${page.images.length} 张图片。`;
					ui.cancel.hidden = true;
					saveArchiveManually({ preventDefault() { } });
				} catch (error) {
					if (error.name === 'AbortError') {
						setStatus(archiveUrl ? '已取消自动保存；ZIP 已保留，可点击“手动保存 ZIP”。' : '已取消下载。');
					} else {
						setStatus(archiveUrl
							? `ZIP 已生成，但自动保存失败：${error.message || error}。请点击“手动保存 ZIP”。${archiveSummary}`
							: `保存失败：${error.message || error}`);
					}
				} finally {
					activeController = null;
					ui.download.disabled = false;
					ui.cancel.hidden = true;
				}
			}

			const ui = {
				download: section.addButton('下载本页 ZIP', saveCurrentPage, { className: 'download' }),
				cancel: section.addButton('取消', () => activeController?.abort(), { className: 'cancel secondary', hidden: true }),
				save: section.addLink('手动保存 ZIP', { className: 'save', hidden: true })
			};
			ui.save.addEventListener('click', saveArchiveManually);
			setStatus('');
			GM_registerMenuCommand('下载当前 Telegraph 页面 ZIP', saveCurrentPage);
			return {
				onPageHide() {
					activeController?.abort();
					releaseArchive();
				}
			};
		}
	};

	// Features provide id, title, optional isAvailable(context), and mount(context, section).
	// mount shares page/resources/files and may return onPageHide/onPageShow lifecycle hooks.
	const FEATURES = [PageArchiveFeature];

	function initialize() {
		if (document.getElementById(PANEL_ID)) return;
		const context = {
			page: createPageContext(),
			resources: { resolveUrl: absoluteUrl, requestBinary, delay },
			files: { sanitizeFilename }
		};
		const features = FEATURES.filter(feature => !feature.isAvailable || feature.isAvailable(context));
		if (!features.length) return;
		const toolbar = createToolbar();
		const lifecycles = [];
		for (const feature of features) {
			const section = toolbar.addSection(feature);
			try {
				lifecycles.push(feature.mount(context, section) || {});
			} catch (error) {
				section.setStatus(`初始化失败：${error.message || error}`);
			}
		}
		window.addEventListener('pagehide', event => {
			for (const lifecycle of lifecycles) lifecycle.onPageHide?.();
			if (!event.persisted) toolbar.destroy?.();
		});
		window.addEventListener('pageshow', () => {
			for (const lifecycle of lifecycles) lifecycle.onPageShow?.();
		});
	}

	initialize();
})();
