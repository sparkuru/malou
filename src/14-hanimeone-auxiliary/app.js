// ==UserScript==
// @name         Hanime1 Auxiliary
// @namespace    https://github.com/wkyuu/slumbernana-monkey
// @version      0.2.3
// @description  Hanime1 一键下载与清单批量下载辅助
// @author       wkyuu
// @match        https://hanime1.me/*
// @match        https://www.hanime1.me/*
// @icon         https://www.google.com/s2/favicons?sz=64&domain=hanime1.me
// @grant        GM_download
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_openInTab
// @grant        GM_notification
// @connect      vdownload.hembed.com
// @run-at       document-idle
// @noframes
// ==/UserScript==

(function () {
	'use strict';

	const SITE_HOST_PATTERN = /(^|\.)hanime1\.me$/i;
	const WATCH_PATH_PATTERN = /^\/watch\/?$/i;
	const DOWNLOAD_PATH_PATTERN = /^\/download\/?$/i;
	const VIDEO_ID_PATTERN = /^[a-z0-9_-]+$/i;
	const MEDIA_EXTENSIONS = new Set(['mp4', 'm4v', 'webm', 'mkv', 'mov', 'avi', 'flv']);
	const QUALITY_PATTERN = /(?:^|[^\d])(\d{3,4})\s*[pP]\b/g;
	const DIMENSION_PATTERN = /(?:^|[^\d])(\d{3,4})\s*[x×]\s*(\d{3,4})(?:$|[^\d])/gi;
	const K_PATTERN = /(?:^|[^\d])([248])\s*[kK]\b/g;
	const PANEL_ID = 'hanime1-auxiliary-panel';
	const INSTANCE_KEY = '__hanime1AuxiliaryInstance__';
	const DOWNLOAD_STATUS_ID = 'hanime1-auxiliary-download-status';
	const PLAYLIST_ROOT_SELECTOR = '#playlist-scroll';
	const PLAYLIST_ITEM_SELECTOR = '.related-watch-wrap';
	const JOB_STORAGE_PREFIX = 'hanime1-auxiliary-job:';
	const AUTO_DOWNLOAD_PARAMETER = 'autoDownload';
	const JOB_PARAMETER = 'hanime1AuxJob';
	const INDEX_PARAMETER = 'hanime1AuxIndex';
	const DOWNLOAD_PAGE_TIMEOUT = 45_000;
	const QUEUE_GAP = 800;
	const CLOSE_DELAY = 700;

	const state = {
		routeTimer: null,
		routeKey: '',
		domObserver: null,
		downloadPromise: null,
		watchController: null,
		historyMethods: null
	};

	function getApi(name) {
		try {
			if (name === 'download' && typeof GM_download === 'function') return GM_download;
			if (name === 'getValue' && typeof GM_getValue === 'function') return GM_getValue;
			if (name === 'setValue' && typeof GM_setValue === 'function') return GM_setValue;
			if (name === 'openInTab' && typeof GM_openInTab === 'function') return GM_openInTab;
			if (name === 'notification' && typeof GM_notification === 'function') return GM_notification;
			if (typeof GM !== 'undefined') {
				const modernNames = {
					download: 'download',
					getValue: 'getValue',
					setValue: 'setValue',
					openInTab: 'openInTab'
				};
				const modernName = modernNames[name];
				if (modernName && typeof GM[modernName] === 'function') {
					return GM[modernName].bind(GM);
				}
			}
		} catch (error) {
			console.warn('[Hanime1 Auxiliary] 获取脚本管理器接口失败', error);
		}
		return null;
	}

	async function storageGet(key, fallback = null) {
		const getValue = getApi('getValue');
		if (getValue) {
			try {
				return await getValue(key, fallback);
			} catch (error) {
				console.warn('[Hanime1 Auxiliary] 读取队列失败', error);
			}
		}

		try {
			const value = localStorage.getItem(key);
			return value === null ? fallback : JSON.parse(value);
		} catch (error) {
			return fallback;
		}
	}

	async function storageSet(key, value) {
		const setValue = getApi('setValue');
		if (setValue) {
			await setValue(key, value);
			return;
		}

		localStorage.setItem(key, JSON.stringify(value));
	}

	function notify(text, title = 'Hanime1 Auxiliary') {
		const notification = getApi('notification');
		if (!notification) {
			return;
		}

		try {
			notification({ title, text, timeout: 5000 });
		} catch (error) {
			console.warn('[Hanime1 Auxiliary] 发送通知失败', error);
		}
	}

	function isSiteUrl(urlText) {
		try {
			return SITE_HOST_PATTERN.test(new URL(urlText, window.location.href).hostname);
		} catch (error) {
			return false;
		}
	}

	function parseVideoUrl(urlText) {
		try {
			const url = new URL(urlText, window.location.href);
			if (!SITE_HOST_PATTERN.test(url.hostname) || !WATCH_PATH_PATTERN.test(url.pathname)) {
				return null;
			}

			const id = (url.searchParams.get('v') || '').trim();
			if (!VIDEO_ID_PATTERN.test(id)) {
				return null;
			}

			return { id, url };
		} catch (error) {
			return null;
		}
	}

	function getCurrentVideoId() {
		return parseVideoUrl(window.location.href)?.id || '';
	}

	function buildWatchUrl(id) {
		const url = new URL('/watch', window.location.origin);
		url.searchParams.set('v', id);
		return url.href;
	}

	function buildDownloadPageUrl(videoUrl, jobId = '', index = null) {
		const video = parseVideoUrl(videoUrl);
		if (!video) {
			throw new Error('无效的视频地址');
		}

		const url = new URL('/download', video.url.origin);
		url.searchParams.set('v', video.id);
		url.searchParams.set(AUTO_DOWNLOAD_PARAMETER, 'true');
		if (jobId) {
			url.searchParams.set(JOB_PARAMETER, jobId);
			url.searchParams.set(INDEX_PARAMETER, String(index));
		}
		return url.href;
	}

	function isDownloadPage() {
		return SITE_HOST_PATTERN.test(window.location.hostname)
			&& DOWNLOAD_PATH_PATTERN.test(window.location.pathname)
			&& Boolean(new URLSearchParams(window.location.search).get('v'));
	}

	function isAutoDownloadPage() {
		if (!isDownloadPage()) {
			return false;
		}

		const value = new URLSearchParams(window.location.search).get(AUTO_DOWNLOAD_PARAMETER);
		return /^(?:1|true|yes)$/i.test(value || '');
	}

	function getJobKey(jobId) {
		return `${JOB_STORAGE_PREFIX}${jobId}`;
	}

	function createJobId() {
		const randomPart = Math.random().toString(36).slice(2, 10);
		return `${Date.now().toString(36)}-${randomPart}`;
	}

	function normalizeText(text) {
		return String(text || '').replace(/\s+/gu, ' ').trim();
	}

	function getElementUrl(element) {
		if (!(element instanceof Element)) {
			return '';
		}

		const value = element.getAttribute('href') || element.getAttribute('data-href') || '';
		return value.trim();
	}

	function collectVideoLinkElements(root) {
		const elements = [];
		if (root instanceof Element && root.matches('a[href], [data-href]')) {
			elements.push(root);
		}
		if (typeof root?.querySelectorAll !== 'function') {
			return elements;
		}

		root.querySelectorAll('a[href], [data-href]').forEach(element => elements.push(element));
		return elements;
	}

	function collectWatchLinks(root) {
		const links = [];
		const seen = new Set();
		const playlistItems = root?.querySelectorAll?.(PLAYLIST_ITEM_SELECTOR);
		const elements = playlistItems?.length
			? Array.from(playlistItems).flatMap(item => collectVideoLinkElements(item))
			: collectVideoLinkElements(root);
		elements.forEach(element => {
			const parsed = parseVideoUrl(getElementUrl(element));
			if (!parsed || seen.has(parsed.id)) {
				return;
			}

			seen.add(parsed.id);
			links.push({
				id: parsed.id,
				url: buildWatchUrl(parsed.id),
				title: normalizeText(element.getAttribute('title') || element.textContent)
			});
		});
		return links;
	}

	function isPlaylistHeading(element) {
		const text = normalizeText(element.textContent).toLowerCase();
		return text.startsWith('清單')
			|| text.startsWith('播放清單')
			|| text === 'playlist'
			|| text.startsWith('playlist ')
			|| text === 'series'
			|| text.startsWith('series ');
	}

	function scorePlaylistRoot(element, depth, links) {
		const className = typeof element.className === 'string' ? element.className : '';
		const classScore = /(playlist|series|episode|watch-list|video-list)/i.test(className) ? 100 : 0;
		const semanticScore = element.matches('aside, section') ? 20 : 0;
		const broadContainerPenalty = element.matches('main, body, html') ? 1000 : 0;
		return classScore + semanticScore + Math.min(links.length, 20) - (depth * 3) - broadContainerPenalty;
	}

	function findPlaylistRoots() {
		const roots = [];
		const playlist = document.querySelector(PLAYLIST_ROOT_SELECTOR);
		if (playlist) {
			return collectWatchLinks(playlist).length ? [playlist] : [];
		}

		const headings = Array.from(document.querySelectorAll('h1, h2, h3, h4, h5, h6, [role="heading"]'))
			.filter(isPlaylistHeading);

		headings.forEach(heading => {
			let element = heading.parentElement;
			let depth = 0;
			let best = null;

			while (element && depth < 8) {
				const links = collectWatchLinks(element);
				if (links.length) {
					const score = scorePlaylistRoot(element, depth, links);
					if (!best || score > best.score) {
						best = { element, score };
					}
				}
				element = element.parentElement;
				depth += 1;
			}

			if (best && !roots.includes(best.element)) {
				roots.push(best.element);
			}
		});

		if (roots.length) {
			return roots;
		}

		const fallbackSelectors = [
			PLAYLIST_ROOT_SELECTOR,
			'[class*="playlist"]',
			'[class*="series"]',
			'[class*="episode-list"]',
			'[class*="watch-list"]'
		];
		fallbackSelectors.forEach(selector => {
			document.querySelectorAll(selector).forEach(element => {
				if (collectWatchLinks(element).length && !roots.includes(element)) {
					roots.push(element);
				}
			});
		});
		return roots;
	}

	function getPlaylistEntries() {
		const entries = [];
		const seen = new Set();
		findPlaylistRoots().forEach(root => {
			collectWatchLinks(root).forEach(entry => {
				if (seen.has(entry.id)) {
					return;
				}

				seen.add(entry.id);
				entries.push(entry);
			});
		});
		return entries;
	}

	function isUsableTitle(text) {
		const value = normalizeText(text);
		if (!value || value.length < 2 || value.length > 300) {
			return false;
		}
		return !/^(?:下載|下載影片|下載選項|download|download video|download options|影片下載|清單|播放清單|playlist|series|評論|comment|相關影片|related)$/i.test(value);
	}

	function getPageTitle() {
		const preferredSelectors = [
			'h3',
			'[data-video-title]',
			'.video-show-title',
			'.video-title',
			'[class*="video-title"]',
			'h1',
			'h2'
		];

		for (const selector of preferredSelectors) {
			for (const element of document.querySelectorAll(selector)) {
				const title = normalizeText(element.textContent);
				if (isUsableTitle(title)) {
					return title;
				}
			}
		}

		const documentTitle = normalizeText(document.title)
			.replace(/\s*[-|–—]\s*(?:H動漫|裏番|Hanime1).*$/iu, '')
			.trim();
		return isUsableTitle(documentTitle) ? documentTitle : 'hanime1-video';
	}

	function sanitizeFilename(title) {
		let name = normalizeText(title)
			.replace(/[\\/:*?"<>|\u0000-\u001f\u007f]/gu, '_')
			.replace(/[. ]+$/gu, '')
			.trim();
		if (!name) {
			name = 'hanime1-video';
		}
		if (/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/iu.test(name)) {
			name = `_${name}`;
		}

		const encoder = typeof TextEncoder === 'function' ? new TextEncoder() : null;
		while (encoder && encoder.encode(name).length > 180) {
			name = Array.from(name).slice(0, -1).join('');
		}
		return name.replace(/[. ]+$/gu, '') || 'hanime1-video';
	}

	function getDirectUrl(element) {
		const attributes = ['data-url', 'data-download', 'data-src', 'href'];
		for (const attribute of attributes) {
			const value = (element.getAttribute(attribute) || '').trim();
			if (!value) {
				continue;
			}

			try {
				const url = new URL(value, window.location.href);
				if (url.protocol === 'http:' || url.protocol === 'https:') {
					return url.href;
				}
			} catch (error) {
				// Try the next supported attribute.
			}
		}
		return '';
	}

	function getDownloadRow(element) {
		return element.closest('tr, li, [class*="download"], [class*="quality"]') || element.parentElement || element;
	}

	function parseQuality(text) {
		const value = normalizeText(text);
		let best = -1;
		for (const match of value.matchAll(QUALITY_PATTERN)) {
			best = Math.max(best, Number(match[1]));
		}
		for (const match of value.matchAll(DIMENSION_PATTERN)) {
			best = Math.max(best, Number(match[2]));
		}
		for (const match of value.matchAll(K_PATTERN)) {
			best = Math.max(best, { 2: 1440, 4: 2160, 8: 4320 }[match[1]]);
		}
		return best;
	}

	function getCandidateExtension(candidate) {
		const rowText = normalizeText(getDownloadRow(candidate.element).textContent);
		const filename = candidate.element.getAttribute('download') || '';
		const source = `${filename} ${candidate.url} ${rowText}`;
		const mediaMatch = source.match(/(?:^|[\s./_-])(mp4|m4v|webm|mkv|mov|avi|flv)(?:$|[\s?#._-])/i);
		return mediaMatch && MEDIA_EXTENSIONS.has(mediaMatch[1].toLowerCase())
			? mediaMatch[1].toLowerCase()
			: 'mp4';
	}

	function collectDownloadCandidates() {
		const directSelectors = [
			'table.download-table a[data-url]',
			'a[data-url][download]',
			'a[data-url]'
		];
		const fallbackSelectors = [
			'table.download-table a[download]',
			'table.download-table a[href]',
			'a[download]'
		];
		const elements = [];
		const seenElements = new Set();
		const directElements = directSelectors.flatMap(selector => Array.from(document.querySelectorAll(selector)));
		const hasUsableDirectElement = directElements.some(element => {
			const url = getDirectUrl(element);
			return url && !isSiteUrl(url);
		});
		const selectors = hasUsableDirectElement ? directSelectors : [
			...fallbackSelectors,
			'a.exoclick-popunder.juicyads-popunder',
			'a[style*="background-color: crimson"]'
		];
		selectors.forEach(selector => {
			document.querySelectorAll(selector).forEach(element => {
				if (!seenElements.has(element)) {
					seenElements.add(element);
					elements.push(element);
				}
			});
		});

		return elements.map((element, index) => {
			const url = getDirectUrl(element);
			if (!url || isSiteUrl(url)) {
				return null;
			}

			const row = getDownloadRow(element);
			const text = [
				element.getAttribute('data-quality'),
				element.getAttribute('data-resolution'),
				element.getAttribute('download'),
				element.textContent,
				row.textContent
			].join(' ');
			const priority = (element.hasAttribute('data-url') ? 3 : 0)
				+ (element.hasAttribute('download') ? 1 : 0)
				+ (element.closest('table.download-table') ? 2 : 0);

			return { element, url, quality: parseQuality(text), priority, index };
		}).filter(Boolean);
	}

	function findBestDownloadCandidate() {
		const candidates = collectDownloadCandidates();
		if (!candidates.length) {
			return null;
		}

		const qualityCandidates = candidates.filter(candidate => candidate.quality >= 0);
		const pool = qualityCandidates.length ? qualityCandidates : candidates;
		return [...pool].sort((left, right) => {
			if (right.quality !== left.quality) return right.quality - left.quality;
			if (right.priority !== left.priority) return right.priority - left.priority;
			return left.index - right.index;
		})[0];
	}

	function waitForDownloadCandidate(timeout = DOWNLOAD_PAGE_TIMEOUT) {
		return new Promise((resolve, reject) => {
			let settled = false;
			let interval = null;
			let timeoutId = null;
			let observer = null;

			const finish = (callback, value) => {
				if (settled) return;
				settled = true;
				window.clearInterval(interval);
				window.clearTimeout(timeoutId);
				observer?.disconnect();
				callback(value);
			};
			const check = () => {
				const candidate = findBestDownloadCandidate();
				if (candidate) finish(resolve, candidate);
			};

			check();
			if (settled) return;
			interval = window.setInterval(check, 300);
			timeoutId = window.setTimeout(() => finish(reject, new Error('下载页中没有找到可用的视频链接')), timeout);
			if (document.documentElement) {
				observer = new MutationObserver(check);
				observer.observe(document.documentElement, { childList: true, subtree: true, attributes: true });
			}
		});
	}

	function getFilename(candidate) {
		const extension = getCandidateExtension(candidate);
		const title = sanitizeFilename(getPageTitle());
		const extensionPattern = new RegExp(`\\.${extension}$`, 'i');
		return `${title.replace(extensionPattern, '')}.${extension}`;
	}

	function startNativeDownload(url, filename) {
		const anchor = document.createElement('a');
		anchor.href = url;
		anchor.download = filename;
		anchor.rel = 'noreferrer';
		anchor.style.display = 'none';
		document.body.appendChild(anchor);
		anchor.click();
		window.setTimeout(() => anchor.remove(), 1000);
	}

	function startManagedDownload(url, filename) {
		const download = getApi('download');
		if (!download) {
			startNativeDownload(url, filename);
			return Promise.resolve({ completed: false, fallback: true });
		}

		return new Promise(resolve => {
			let settled = false;
			const finish = result => {
				if (settled) return;
				settled = true;
				resolve(result);
			};
			const options = {
				url,
				name: filename,
				saveAs: false,
				conflictAction: 'uniquify',
				headers: { Referer: 'https://hanime1.me/', Origin: 'https://hanime1.me' },
				onload: () => finish({ completed: true, fallback: false }),
				onerror: error => {
					console.warn('[Hanime1 Auxiliary] GM_download 失败，改用浏览器下载', error);
					try {
						startNativeDownload(url, filename);
					} finally {
						finish({ completed: false, fallback: true });
					}
				},
				ontimeout: () => {
					try {
						startNativeDownload(url, filename);
					} finally {
						finish({ completed: false, fallback: true });
					}
				}
			};

			try {
				const request = download(options);
				if (request && typeof request.then === 'function') {
					request.then(() => finish({ completed: true, fallback: false }))
						.catch(error => {
							console.warn('[Hanime1 Auxiliary] 下载请求失败，改用浏览器下载', error);
							startNativeDownload(url, filename);
							finish({ completed: false, fallback: true });
						});
				}
			} catch (error) {
				console.warn('[Hanime1 Auxiliary] 调用下载接口失败，改用浏览器下载', error);
				startNativeDownload(url, filename);
				finish({ completed: false, fallback: true });
			}
		});
	}

	function setDownloadPageStatus(text, isError = false) {
		let status = document.getElementById(DOWNLOAD_STATUS_ID);
		if (!status) {
			status = document.createElement('div');
			status.id = DOWNLOAD_STATUS_ID;
			status.style.cssText = [
				'position:fixed', 'right:16px', 'bottom:16px', 'z-index:2147483647',
				'box-sizing:border-box', 'max-width:min(420px,calc(100vw - 32px))',
				'padding:10px 14px', 'border-radius:8px', 'color:#fff',
				'background:#202124eF', 'font:14px/1.5 system-ui,sans-serif',
				'box-shadow:0 3px 16px #0004', 'overflow-wrap:anywhere'
			].join(';');
			document.body.append(status);
		}
		status.style.background = isError ? '#a32626eF' : '#202124eF';
		status.textContent = text;
	}

	function closeDownloadPage() {
		window.setTimeout(() => window.close(), CLOSE_DELAY);
	}

	async function updateJob(jobId, updater) {
		const key = getJobKey(jobId);
		const job = await storageGet(key, null);
		if (!job || !Array.isArray(job.items)) {
			return null;
		}

		const nextJob = typeof updater === 'function' ? updater({ ...job }) : { ...job, ...updater };
		await storageSet(key, nextJob);
		return nextJob;
	}

	async function openBackgroundTab(url) {
		const openInTab = getApi('openInTab');
		if (openInTab) {
			try {
				const result = openInTab(url, {
					active: false,
					insert: true,
					setParent: true,
					loadInBackground: true
				});
				if (result && typeof result.then === 'function') {
					await result;
				}
				return true;
			} catch (error) {
				console.warn('[Hanime1 Auxiliary] 无法打开后台标签页', error);
			}
		}

		try {
			const tab = window.open(url, '_blank', 'noopener,noreferrer');
			return Boolean(tab);
		} catch (error) {
			return false;
		}
	}

	async function openFlowPage(url) {
		if (await openBackgroundTab(url)) {
			return true;
		}

		window.location.assign(url);
		return true;
	}

	async function processSingleDownloadPage() {
		try {
			setDownloadPageStatus('正在寻找最高画质…');
			const candidate = await waitForDownloadCandidate();
			const filename = getFilename(candidate);
			setDownloadPageStatus(`开始下载：${filename}`);
			const result = await startManagedDownload(candidate.url, filename);
			if (result.completed) {
				setDownloadPageStatus(`下载完成：${filename}`);
				notify(`下载完成：${filename}`);
				closeDownloadPage();
				return;
			}

			setDownloadPageStatus(`已触发浏览器下载：${filename}；请确认下载已开始`);
			notify(`已触发下载：${filename}`);
		} catch (error) {
			console.error('[Hanime1 Auxiliary] 单集下载失败', error);
			setDownloadPageStatus(`下载失败：${error.message}`, true);
			notify(`下载失败：${error.message}`);
		}
	}

	async function openNextQueueItem(job, nextIndex) {
		const nextUrl = buildDownloadPageUrl(job.items[nextIndex], job.id, nextIndex);
		if (await openBackgroundTab(nextUrl)) {
			closeDownloadPage();
			return true;
		}

		window.location.assign(nextUrl);
		return true;
	}

	async function processBatchDownloadPage(jobId, index) {
		const key = getJobKey(jobId);
		const job = await storageGet(key, null);
		if (!job || !Array.isArray(job.items) || !job.items.length) {
			throw new Error('找不到批量下载队列，可能已被清理');
		}
		if (!Number.isInteger(index) || index < 0 || index >= job.items.length) {
			throw new Error('批量下载队列索引无效');
		}

		if (Array.isArray(job.completed) && job.completed.includes(index)) {
			if (index + 1 < job.items.length) {
				await openNextQueueItem(job, index + 1);
			}
			return;
		}

		await updateJob(jobId, current => ({
			...current,
			status: 'downloading',
			currentIndex: index,
			currentTitle: ''
		}));

		try {
			setDownloadPageStatus(`正在处理第 ${index + 1}/${job.items.length} 集…`);
			const candidate = await waitForDownloadCandidate();
			const filename = getFilename(candidate);
			await updateJob(jobId, current => ({ ...current, currentTitle: filename }));
			setDownloadPageStatus(`开始下载第 ${index + 1}/${job.items.length} 集：${filename}`);
			const result = await startManagedDownload(candidate.url, filename);
			const completed = Array.from(new Set([...(job.completed || []), index])).sort((left, right) => left - right);
			const nextJob = await updateJob(jobId, current => ({
				...current,
				completed,
				currentTitle: filename,
				status: index + 1 < job.items.length ? 'queued' : 'completed',
				finishedAt: index + 1 < job.items.length ? null : Date.now()
			}));

			if (index + 1 >= job.items.length) {
				setDownloadPageStatus(`批量下载完成：${filename}`);
				notify(`批量下载完成，共 ${job.items.length} 集`);
				closeDownloadPage();
				return;
			}

			if (!result.completed) {
				await new Promise(resolve => window.setTimeout(resolve, 1500));
			} else {
				await new Promise(resolve => window.setTimeout(resolve, QUEUE_GAP));
			}
			await openNextQueueItem(nextJob || job, index + 1);
		} catch (error) {
			console.error('[Hanime1 Auxiliary] 批量下载失败', error);
			await updateJob(jobId, current => ({
				...current,
				status: 'error',
				error: error.message,
				failedIndex: index
			}));
			setDownloadPageStatus(`第 ${index + 1} 集下载失败：${error.message}`, true);
			notify(`批量下载暂停：第 ${index + 1} 集失败`);
		}
	}

	function startAutoDownloadPage() {
		if (state.downloadPromise || !isAutoDownloadPage()) {
			return;
		}

		state.downloadPromise = (async () => {
			const params = new URLSearchParams(window.location.search);
			const jobId = params.get(JOB_PARAMETER) || '';
			if (jobId) {
				const index = Number.parseInt(params.get(INDEX_PARAMETER) || '', 10);
				await processBatchDownloadPage(jobId, index);
				return;
			}
			await processSingleDownloadPage();
		})().catch(error => {
			console.error('[Hanime1 Auxiliary] 自动下载流程失败', error);
			setDownloadPageStatus(`自动下载失败：${error.message}`, true);
			notify(`自动下载失败：${error.message}`);
		});
	}

	function createWatchController() {
		const FAB_SIZE = 54;
		const EDGE_GAP = 16;
		const DRAG_THRESHOLD = 6;
		const POSITION_KEY = `${PANEL_ID}:position`;
		const panel = document.createElement('div');
		panel.id = PANEL_ID;
		const shadow = panel.attachShadow({ mode: 'open' });
		shadow.innerHTML = `
			<style>
				:host { position: fixed; left: 0; top: 0; width: ${FAB_SIZE}px; height: ${FAB_SIZE}px;
					z-index: 2147483646; display: block; contain: layout style; }
				.surface { position: relative; width: ${FAB_SIZE}px; height: ${FAB_SIZE}px;
					color: #1f2937; font: 14px/1.5 system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; }
				.menu { position: absolute; z-index: 1; box-sizing: border-box; width: max-content;
					min-width: 250px; max-width: min(330px, calc(100vw - 32px));
					padding: 12px; border: 1px solid #e5b4be; border-radius: 14px;
					background: rgba(255, 250, 251, .98); color: #3f2930;
					box-shadow: 0 8px 28px rgba(111, 31, 49, .2); backdrop-filter: blur(8px);
					transform-origin: bottom right; animation: menu-in 160ms ease-out both; }
				.menu[data-placement="bottom-left"] { top: calc(100% + 10px); left: 0; transform-origin: top left; }
				.menu[data-placement="bottom-right"] { top: calc(100% + 10px); right: 0; transform-origin: top right; }
				.menu[data-placement="top-left"] { bottom: calc(100% + 10px); left: 0; transform-origin: bottom left; }
				.menu[data-placement="top-right"] { bottom: calc(100% + 10px); right: 0; transform-origin: bottom right; }
				.heading { display: block; margin: 0 0 10px; font-size: 14px; }
				.action-row { display: flex; align-items: center; justify-content: space-between; gap: 14px; }
				.action-row + .action-row { margin-top: 8px; }
				.action-label { max-width: 220px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
				.actions button { display: grid; place-items: center; flex: 0 0 auto; width: 42px; height: 42px;
					padding: 0; border: 1px solid #c77889; border-radius: 50%; cursor: pointer;
					background: #fff; color: #a63e56; font: inherit; box-shadow: 0 3px 10px rgba(111, 31, 49, .14);
					transition: background 160ms ease, color 160ms ease, transform 160ms ease; }
				.actions button::before { content: attr(data-icon); font-size: 22px; line-height: 1; }
				.actions button:hover { background: #a63e56; color: #fff; transform: translateY(-1px); }
				.actions button:disabled { opacity: .45; cursor: wait; transform: none; }
				.status { max-width: 290px; margin-top: 10px; color: #795b64; font-size: 12px; overflow-wrap: anywhere; }
				.fab-toggle { position: absolute; inset: 0; z-index: 2; display: grid; place-items: center;
					width: ${FAB_SIZE}px; height: ${FAB_SIZE}px; padding: 0; border: 1px solid #c77889;
					border-radius: 50%; cursor: grab; background: #fff4f6; color: #a63e56;
					box-shadow: 0 7px 18px rgba(111, 31, 49, .22); font: inherit; touch-action: none;
					user-select: none; transition: transform 160ms ease, box-shadow 160ms ease; }
				.fab-toggle:hover { transform: translateY(-1px); box-shadow: 0 10px 22px rgba(111, 31, 49, .28); }
				.fab-toggle:active { transform: scale(.94); }
				.fab-toggle:focus-visible, .actions button:focus-visible { outline: 3px solid #e1a2b0; outline-offset: 3px; }
				.fab-icon { display: block; font-size: 27px; line-height: 1; transition: transform 160ms ease; }
				:host([data-expanded]) .fab-icon { transform: rotate(45deg); }
				:host([data-dragging]) .fab-toggle { cursor: grabbing; transform: scale(1.06); }
				[hidden] { display: none !important; }
				@keyframes menu-in { from { opacity: 0; transform: scale(.96) translateY(4px); }
					to { opacity: 1; transform: scale(1) translateY(0); } }
				@media (prefers-reduced-motion: reduce) { *, *::before, *::after {
					animation-duration: .01ms !important; transition-duration: .01ms !important; } }
			</style>
			<div class="surface">
				<div class="menu" role="group" aria-label="Hanime1 辅助下载" hidden>
					<strong class="heading">Hanime1 辅助下载</strong>
					<div class="actions">
						<div class="action-row"><span class="action-label">一键下载最高画质</span>
							<button type="button" data-action="single" data-icon="↓" aria-label="一键下载最高画质"></button></div>
						<div class="action-row"><span class="action-label">批量下载清单</span>
							<button type="button" data-action="batch" data-icon="⇩" aria-label="批量下载清单"></button></div>
					</div>
					<div class="status" role="status" aria-live="polite" hidden></div>
				</div>
				<button class="fab-toggle" type="button" aria-expanded="false" aria-label="打开 Hanime1 辅助下载" title="Hanime1 辅助下载">
					<span class="fab-icon" aria-hidden="true">+</span>
				</button>
			</div>`;
		(document.body || document.documentElement).append(panel);

		const menu = shadow.querySelector('.menu');
		const toggle = shadow.querySelector('.fab-toggle');
		const singleButton = shadow.querySelector('[data-action="single"]');
		const batchButton = shadow.querySelector('[data-action="batch"]');
		const status = shadow.querySelector('.status');
		let expanded = false;
		let position = null;
		let pointerState = null;
		let suppressClick = false;
		let placementFrame = 0;

		function clampPosition(left, top) {
			const maxLeft = Math.max(EDGE_GAP, window.innerWidth - FAB_SIZE - EDGE_GAP);
			const maxTop = Math.max(EDGE_GAP, window.innerHeight - FAB_SIZE - EDGE_GAP);
			return {
				left: Math.min(maxLeft, Math.max(EDGE_GAP, Number.isFinite(left) ? left : maxLeft)),
				top: Math.min(maxTop, Math.max(EDGE_GAP, Number.isFinite(top) ? top : maxTop))
			};
		}

		function readPosition() {
			try {
				const saved = JSON.parse(localStorage.getItem(POSITION_KEY) || 'null');
				if (saved && Number.isFinite(saved.left) && Number.isFinite(saved.top)) {
					return clampPosition(saved.left, saved.top);
				}
			} catch (error) {
				// Position memory is optional; restricted storage must not break the toolbar.
			}
			return clampPosition(window.innerWidth - FAB_SIZE - EDGE_GAP, window.innerHeight - FAB_SIZE - EDGE_GAP);
		}

		function persistPosition() {
			try {
				localStorage.setItem(POSITION_KEY, JSON.stringify(position));
			} catch (error) {
				// Position memory is optional.
			}
		}

		function applyPosition(next, persist = false) {
			position = clampPosition(next.left, next.top);
			panel.style.left = `${position.left}px`;
			panel.style.top = `${position.top}px`;
			if (persist) persistPosition();
		}

		function updatePlacement() {
			if (!expanded) return;
			const rect = toggle.getBoundingClientRect();
			const menuRect = menu.getBoundingClientRect();
			const menuWidth = menuRect.width || 280;
			const menuHeight = menuRect.height || 160;
			const spaceAbove = rect.top - EDGE_GAP;
			const spaceBelow = window.innerHeight - rect.bottom - EDGE_GAP;
			const vertical = spaceBelow >= menuHeight || spaceBelow >= spaceAbove ? 'bottom' : 'top';
			const canAlignLeft = rect.left + menuWidth <= window.innerWidth - EDGE_GAP;
			const horizontal = rect.right - menuWidth >= EDGE_GAP ? 'right' : canAlignLeft ? 'left' : 'right';
			menu.dataset.placement = `${vertical}-${horizontal}`;
		}

		function schedulePlacement() {
			if (!expanded || placementFrame) return;
			placementFrame = window.requestAnimationFrame(() => {
				placementFrame = 0;
				updatePlacement();
			});
		}

		function setExpanded(value, focus = false) {
			expanded = Boolean(value);
			panel.toggleAttribute('data-expanded', expanded);
			toggle.setAttribute('aria-expanded', String(expanded));
			menu.hidden = !expanded;
			if (expanded) {
				menu.dataset.placement = 'top-right';
				schedulePlacement();
				if (focus) window.setTimeout(() => singleButton.focus(), 0);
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
			try { toggle.releasePointerCapture?.(event.pointerId); } catch (error) { /* already released */ }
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
			setExpanded(!expanded, event.detail === 0 && !expanded);
		}

		function onDocumentPointerDown(event) {
			if (expanded && !event.composedPath().includes(panel)) setExpanded(false);
		}

		function onKeyDown(event) {
			if (event.key === 'Escape' && expanded) {
				event.preventDefault();
				setExpanded(false, true);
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

		const controller = {
			panel,
			jobId: '',
			monitorTimer: null,
			updateTimer: null,
			busy: false,
			setStatus(text) {
				status.textContent = text;
				status.hidden = !text;
			},
			scheduleUpdate() {
				if (controller.updateTimer) return;
				controller.updateTimer = window.setTimeout(() => {
					controller.updateTimer = null;
					controller.update();
				}, 120);
			},
			update() {
				const entries = getPlaylistEntries();
				batchButton.setAttribute('aria-label', entries.length
					? `批量下载清单（${entries.length} 集）`
					: '批量下载清单');
				batchButton.disabled = controller.busy || !entries.length;
				singleButton.disabled = controller.busy;
				if (!controller.jobId && !controller.busy) {
					controller.setStatus(entries.length
						? `已识别清单：${entries.length} 集`
						: '等待清单加载…');
				}
			},
			async monitorJob(jobId) {
				controller.jobId = jobId;
				if (controller.monitorTimer) window.clearInterval(controller.monitorTimer);
				const stopMonitor = () => {
					if (!controller.monitorTimer) return;
					window.clearInterval(controller.monitorTimer);
					controller.monitorTimer = null;
				};
				const refresh = async () => {
					const job = await storageGet(getJobKey(jobId), null);
					if (!job) {
						stopMonitor();
						controller.setStatus('批量队列不存在或已结束');
						return;
					}
					const completed = Array.isArray(job.completed) ? job.completed.length : 0;
					if (job.status === 'error') {
						stopMonitor();
						controller.busy = false;
						controller.setStatus(`批量下载暂停：${completed}/${job.items.length} 集；${job.error || '未知错误'}`);
						controller.update();
						return;
					}
					if (job.status === 'completed') {
						stopMonitor();
						controller.busy = false;
						controller.setStatus(`批量下载完成：${completed}/${job.items.length} 集`);
						controller.update();
						return;
					}
					controller.setStatus(`批量下载中：${completed}/${job.items.length} 集${job.currentTitle ? `；${job.currentTitle}` : ''}`);
				};
				controller.monitorTimer = window.setInterval(refresh, 1000);
				await refresh();
			},
			async startSingle() {
				const id = getCurrentVideoId();
				if (!id) {
					controller.setStatus('当前页面不是有效的视频页');
					return;
				}
				controller.busy = true;
				controller.update();
				setExpanded(false);
				try {
					await openFlowPage(buildDownloadPageUrl(buildWatchUrl(id)));
					controller.setStatus('已打开下载页，正在自动选择最高画质…');
				} catch (error) {
					controller.busy = false;
					controller.setStatus(`打开下载页失败：${error.message}`);
					controller.update();
				}
			},
			async startBatch() {
				const entries = getPlaylistEntries();
				if (!entries.length) {
					controller.setStatus('未找到清单中的视频');
					return;
				}

				const id = createJobId();
				const job = {
					id,
					createdAt: Date.now(),
					items: entries.map(entry => entry.url),
					completed: [],
					currentIndex: 0,
					currentTitle: '',
					status: 'queued',
					error: ''
				};
				controller.busy = true;
				controller.update();
				setExpanded(false);
				try {
					await storageSet(getJobKey(id), job);
					controller.monitorJob(id);
					await openFlowPage(buildDownloadPageUrl(entries[0].url, id, 0));
				} catch (error) {
					controller.busy = false;
					await updateJob(id, current => ({ ...current, status: 'error', error: error.message }));
					controller.setStatus(`启动批量下载失败：${error.message}`);
					controller.update();
				}
			}
		};

		singleButton.addEventListener('click', event => {
			event.preventDefault();
			event.stopPropagation();
			void controller.startSingle();
		});
		batchButton.addEventListener('click', event => {
			event.preventDefault();
			event.stopPropagation();
			void controller.startBatch();
		});
		controller.destroy = () => {
			if (controller.monitorTimer) window.clearInterval(controller.monitorTimer);
			if (controller.updateTimer) window.clearTimeout(controller.updateTimer);
			if (placementFrame) window.cancelAnimationFrame(placementFrame);
			document.removeEventListener('pointerdown', onDocumentPointerDown, true);
			document.removeEventListener('keydown', onKeyDown, true);
			window.removeEventListener('resize', onViewportChange);
			window.visualViewport?.removeEventListener('resize', onViewportChange);
			window.visualViewport?.removeEventListener('scroll', onViewportChange);
			panel.remove();
		};
		controller.update();
		return controller;
	}

	function destroyWatchController() {
		if (!state.watchController) return;
		state.watchController.destroy?.();
		state.watchController = null;
	}

	function isWatchPage() {
		return Boolean(parseVideoUrl(window.location.href));
	}

	function applyRoute() {
		const routeKey = `${window.location.pathname}${window.location.search}`;
		if (routeKey === state.routeKey) {
			if (isAutoDownloadPage()) startAutoDownloadPage();
			return;
		}
		state.routeKey = routeKey;

		if (isWatchPage()) {
			if (!state.watchController) state.watchController = createWatchController();
			state.watchController.scheduleUpdate();
		} else {
			destroyWatchController();
		}
		if (isAutoDownloadPage()) startAutoDownloadPage();
	}

	function scheduleRoute() {
		if (state.routeTimer) return;
		state.routeTimer = window.setTimeout(() => {
			state.routeTimer = null;
			applyRoute();
		}, 80);
	}

	function patchHistory() {
		if (state.historyMethods) return;
		state.historyMethods = {};
		['pushState', 'replaceState'].forEach(methodName => {
			const original = window.history[methodName];
			const wrapped = function (...args) {
				const result = original.apply(this, args);
				scheduleRoute();
				return result;
			};
			state.historyMethods[methodName] = { original, wrapped };
			window.history[methodName] = wrapped;
		});
		window.addEventListener('popstate', scheduleRoute);
	}

	function installObserver() {
		if (!document.body || state.domObserver) return;
		state.domObserver = new MutationObserver(() => {
			if (isWatchPage()) {
				state.watchController?.scheduleUpdate();
			}
			if (isAutoDownloadPage()) startAutoDownloadPage();
		});
		state.domObserver.observe(document.body, { childList: true, subtree: true });
	}

	function cleanupInstance() {
		if (state.routeTimer) {
			window.clearTimeout(state.routeTimer);
			state.routeTimer = null;
		}
		state.domObserver?.disconnect();
		state.domObserver = null;
		destroyWatchController();
		window.removeEventListener('popstate', scheduleRoute);
		if (state.historyMethods) {
			Object.entries(state.historyMethods).forEach(([methodName, methods]) => {
				if (window.history[methodName] === methods.wrapped) {
					window.history[methodName] = methods.original;
				}
			});
			state.historyMethods = null;
		}
		if (window[INSTANCE_KEY]?.state === state) {
			delete window[INSTANCE_KEY];
		}
	}

	function initialize() {
		try {
			window[INSTANCE_KEY]?.destroy?.();
		} catch (error) {
			console.warn('[Hanime1 Auxiliary] 清理已有脚本实例失败', error);
		}
		window[INSTANCE_KEY] = { state, destroy: cleanupInstance };
		patchHistory();
		installObserver();
		applyRoute();
	}

	if (document.readyState === 'loading') {
		document.addEventListener('DOMContentLoaded', initialize, { once: true });
	} else {
		initialize();
	}
})();
