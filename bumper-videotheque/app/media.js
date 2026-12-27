'use strict';
// File-name parsing for films and episodes (French release names included).

const VIDEO_EXT = new Set(['.mkv', '.mp4', '.avi', '.m4v', '.mov', '.wmv', '.mpg', '.mpeg', '.ts', '.m2ts', '.webm', '.flv', '.divx', '.ogm', '.vob', '.iso']);

// Tokens that mark the end of a title in a release name.
const TAG_RE = new RegExp('\\b(' + [
	'2160p', '1080[pi]', '720p', '576p', '480p', '4k', 'uhd', 'hdr10\\+?', 'hdr', 'dv', 'sdr',
	'multi', 'vff', 'vfq', 'vfi', 'vf2', 'vof', 'vo', 'vf', 'vost(?:fr)?', 'truefrench', 'french', 'subfrench', 'fr',
	'bluray', 'blu ray', 'bdrip', 'brrip', 'bdremux', 'remux', 'web(?: ?dl| ?rip)?', 'hdtv', 'dvdrip', 'dvd', 'hdlight', 'mhd', 'light', 'webrip',
	'amzn', 'nf', 'dsnp', 'hmax', 'atvp',
	'x26[45]', 'h ?26[45]', 'hevc', 'avc', 'av1', 'xvid', 'divx',
	'ac3', 'eac3', 'dts(?: ?hd)?', 'aac', 'dd[p+]?(?: ?[257] ?[01])?', 'atmos', 'truehd', 'flac', 'mp3',
	'proper', 'repack', '10 ?bits?', '8 ?bits?', 'remastered', 'extended', 'unrated', 'directors cut', 'hybrid',
	'integrale', 'complete', 'saison', 'season', 'custom', 'internal',
].join('|') + ')\\b', 'i');

const LANGS = [
	['MULTI', /\bmulti\b/i], ['VFF', /\b(vff|truefrench)\b/i], ['VFQ', /\bvfq\b/i], ['VFI', /\bvfi\b/i],
	['VF2', /\bvf2\b/i], ['VOF', /\bvof\b/i], ['FRENCH', /\bfrench\b/i], ['VOSTFR', /\bvostfr\b/i],
];

function words(s) {
	return s.replace(/\.(?=[^\s])/g, ' ').replace(/_/g, ' ').replace(/\s+/g, ' ').trim();
}

function stripExt(name) {
	const i = name.lastIndexOf('.');
	return i > 0 && name.length - i <= 6 ? name.slice(0, i) : name;
}

function quality(s) {
	if (/\b(2160p|4k|uhd)\b/i.test(s)) return '4K';
	if (/\b1080[pi]\b/i.test(s)) return '1080p';
	if (/\b720p\b/i.test(s)) return '720p';
	if (/\b(576p|480p|dvdrip|dvd|xvid|divx)\b/i.test(s)) return 'SD';
	return '';
}

function codec(s) {
	if (/\b(x265|h ?265|hevc)\b/i.test(s)) return 'HEVC';
	if (/\bav1\b/i.test(s)) return 'AV1';
	if (/\b(x264|h ?264|avc)\b/i.test(s)) return 'H.264';
	if (/\b(xvid|divx)\b/i.test(s)) return 'XviD';
	return '';
}

function langs(s) {
	return LANGS.filter(([, re]) => re.test(s)).map(([k]) => k);
}

// "Godzilla.x.Kong.The.New.Empire.2024.MULTi.VFQ.1080p" → { title, year }
function titleYear(raw) {
	let s = words(stripExt(raw)).replace(/^\s*[\[(][^\])]*[\])]\s*/, '');
	// Collection numbering: "05 - Thor", "N° 022 - 1967 Walt Disney - Le Livre de la Jungle"
	s = s.replace(/^(?:n°\s*)?\d{1,3}\s*[-–]\s+/i, '');
	let year = null;
	const lead = /^((?:19[2-9]|20[0-4])\d)\s+(?:walt disney\s*[-–]\s*)?(.+)$/i.exec(s);
	if (lead && !/^\d+$/.test(lead[2])) { year = Number(lead[1]); s = lead[2]; }
	let cut = s.length;
	const yr = /(?:^|[\s(\[])((?:19[2-9]|20[0-4])\d)(?=$|[\s)\]])/g;
	let m;
	while ((m = yr.exec(s))) {
		if (m.index + m[0].length - 4 <= 1) continue; // a title that is a year, such as "2012"
		year = year && cut === s.length ? year : Number(m[1]);
		cut = m.index;
	}
	const tag = TAG_RE.exec(s);
	if (tag && tag.index > 0 && tag.index < cut) cut = tag.index;
	let title = s.slice(0, cut).replace(/[\s\-–([{]+$/, '').replace(/\s*\($/, '').trim();
	if (!title) title = s;
	return { title, year };
}

function normalize(title) {
	return title.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase()
		.replace(/&/g, ' and ').replace(/[^a-z0-9]+/g, ' ').replace(/\b(the|le|la|les|l|a|an)\b/g, ' ').replace(/\s+/g, ' ').trim();
}

const ROMAN = { i: 1, ii: 2, iii: 3, iv: 4, v: 5, vi: 6, vii: 7, viii: 8, ix: 9, x: 10 };

// Season and episode from a path relative to the show folder.
function episodeInfo(relParts) {
	const file = relParts[relParts.length - 1];
	const s = words(stripExt(file));
	// Specials, bonuses, OAV: season 0, never counted as missing or duplicate episodes.
	if (/\b(sp[ée]cia(?:l|ux|les?)|bonus|oav|ova|betisier|bêtisier|bande annonce|making of)\b/i.test(relParts.join(' '))) return { season: 0, episode: null, episodeEnd: null };
	let m = /\bS(\d{1,2}) ?E(\d{1,3})(?:[ -]?E?(\d{1,3}))?\b/i.exec(s) || null;
	if (m) return { season: Number(m[1]), episode: Number(m[2]), episodeEnd: m[3] ? Number(m[3]) : null };
	m = /\b(\d{1,2})x(\d{2,3})\b/i.exec(s);
	if (m) return { season: Number(m[1]), episode: Number(m[2]), episodeEnd: null };
	let season = null;
	for (const part of relParts.slice(0, -1)) {
		const w = words(part);
		const sm = /\b(?:season|saison|s)\s?(\d{1,2})\b/i.exec(w) || /\blivre\s+(\d{1,2}|[ivx]+)\b/i.exec(w);
		if (sm) season = /^\d+$/.test(sm[1]) ? Number(sm[1]) : ROMAN[sm[1].toLowerCase()] || null;
	}
	const em = /\b(?:e|ep|episode|épisode)\s?(\d{1,3})\b/i.exec(s) || /(?:^|\s)-\s(\d{1,3})(?:\s|$)/.exec(s) || /^(\d{1,3})(?:\s|$)/.exec(s);
	const episode = em ? Number(em[1]) : null;
	// Episodes numbered without any season (single season or absolute numbering): season 1.
	if (season == null && episode != null) season = 1;
	return { season, episode, episodeEnd: null };
}

function showName(folder) {
	if (/^(saison|season|s)\s?\d{1,2}$/i.test(words(folder))) return 'Série sans nom (dossiers « Saison »)';
	const { title } = titleYear(folder);
	return title.replace(/\s*\(\s*$/, '')
		.replace(/\s+S\d{1,2}(?:\s?-\s?S?\d{1,2})?$/i, '')
		.replace(/\s+(saison|season)\s?\d{1,2}$/i, '').trim() || folder;
}

module.exports = { VIDEO_EXT, titleYear, normalize, quality, codec, langs, episodeInfo, showName, words, stripExt };
