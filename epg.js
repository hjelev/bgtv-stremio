'use strict';

const axios = require('axios');
const zlib = require('zlib');
const { channelKey } = require('./scraper');

// XMLTV guide from open-epg.com (gzipped, ~12 MB unpacked). The free files may
// be downloaded 20 times a day, so keep the refresh interval generous.
const SOURCE = 'https://www.open-epg.com/files/bulgaria.xml.gz';
const HEADERS = {
  'User-Agent': 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
};
const REFRESH_MS = 6 * 60 * 60 * 1000;
const RETRY_MS = 30 * 60 * 1000;

// channelKey(slug) -> guide channel ids, best first. The guide lists several
// feeds for many channels; later ones fill in when the first has no programme.
const CHANNELS = {
  '24-kitchen': ['24Kitchen.bg'],
  '78-tv': ['78TV.bg'],
  'axn': ['AXN.bg', 'AXNBG.bg'],
  'axn-black': ['AXNBlack.bg'],
  'axn-white': ['AXNWhite.bg'],
  'bloomberg-tv': ['BloombergTVBulgaria.bg'],
  'bnt-1': ['BNT1.bg'],
  'bnt-2': ['BNT2.bg'],
  'bnt-3': ['BNT3.bg', 'BNT.bg'],
  'bnt-4': ['BNT4.bg', 'BNTSvyat.bg'],
  'btv': ['bTV.bg', 'bTVBG.bg'],
  'btv-action': ['bTVAction.bg'],
  'btv-cinema': ['bTVCinema.bg'],
  'btv-comedy': ['bTVComedy.bg'],
  'btv-story': ['bTVStory.bg'],
  'bulgaria-on-air': ['BulgariaOnAir.bg', 'BlgariyaOnEr.bg'],
  'cartoon-network': ['CartoonNetworkBulgariaRu.bg', 'CartoonNetworkEn.bg'],
  'city-tv': ['CityTV.bg'],
  'code-fashion-tv': ['CodeFashionTV.bg'],
  'diema': ['Diema.bg'],
  'diema-family': ['DiemaFamily.bg', 'DiemaFemili.bg'],
  'diema-sport': ['DiemaSport.bg'],
  'diema-sport-2': ['DiemaSport2.bg'],
  'diema-sport-3': ['DiemaSport3.bg'],
  'discovery-channel': ['Discovery.bg'],
  'disney-channel': ['DisneyChannelEn.bg', 'DisneyRu.bg'],
  'dstv': ['DSTV.bg'],
  'e-kids': ['EKids.bg'],
  'epic-drama': ['EpicDrama.bg'],
  'euronews-bulgaria': ['EuronewsBulgariaRu.bg', 'EuronewsBGRu.bg'],
  'eurosport-1': ['Eurosport1.bg', 'Eurosport.bg'],
  'eurosport-2': ['Eurosport2.bg'],
  'evrokom': ['Evrokom.bg', 'Eurocom.bg', 'EvrokomNKTV.bg'],
  'folklor-tv': ['Folklor.bg'],
  'food-network': ['FoodNetwork.bg'],
  'id-xtra': ['ID.bg', 'InvestigationDiscovery.bg'],
  'kanal-3': ['Kanal3.bg'],
  'kino-nova': ['KinoNova.bg'],
  'max-one': ['MAXOne.bg'],
  'max-sport-1': ['MAXSport1.bg'],
  'max-sport-2': ['MAXSport2.bg'],
  'max-sport-3': ['MAXSport3.bg'],
  'max-sport-4': ['MAXSport4.bg'],
  'nat-geo': ['NatGeo.bg', 'NationalGeographicBG.bg'],
  'nat-geo-wild': ['NatGeoWild.bg', 'NGWild.bg'],
  'nick-jr': ['NickJunior.bg', 'NickJr.bg'],
  'nickelodeon': ['Nickelodeon.bg'],
  'nicktoons': ['Nicktoons.bg'],
  'nova-news': ['NovaNews.bg'],
  'nova-sport': ['NovaSport.bg'],
  'nova-tv': ['NOVA.bg', 'NOVATV.bg', 'NovaTeleviziya.bg'],
  'planeta': ['PlanetaEn.bg', 'PlanetaRu.bg'],
  'planeta-folk': ['PlanetaFolk.bg'],
  'ring-bg': ['RingBg.bg', 'Ring.bg'],
  'rodina-tv': ['RodinaTV.bg'],
  'skat': ['SKATRu.bg', 'SkatTVEn.bg'],
  'star-channel': ['STARChannel.bg'],
  'star-crime': ['STARCrime.bg'],
  'star-life': ['STARLife.bg'],
  'the-voice': ['TheVoice.bg'],
  'tiankov-tv': ['TyankovFolk.bg'],
  'tlc': ['TLC.bg', 'TLCBalkans.bg'],
  'travel-channel': ['TravelChannel.bg'],
  'travel-tv': ['TravelTV.bg'],
  'tv-1': ['TV1.bg', 'TV1BG.bg'],
  'viasat-explore': ['ViasatExplore.bg'],
  'vtk': ['VTK.bg'],
};

const WANTED = new Set(Object.values(CHANNELS).flat());

// channel id -> programmes sorted by start ({ start, stop, title, desc }, times in ms)
let guide = new Map();

function decodeEntities(s) {
  return s
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)))
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
}

function cleanText(s) {
  // some feeds leave dangling separators behind ("Вкусна Коледа -")
  return decodeEntities(s || '').replace(/\s+/g, ' ').replace(/\s+-\s*$/, '').trim();
}

// "20261124160000 +0200" -> epoch ms
function parseTime(s) {
  const m = /^(\d{4})(\d\d)(\d\d)(\d\d)(\d\d)(\d\d)?(?:\s*([+-])(\d\d)(\d\d))?/.exec(s || '');
  if (!m) return NaN;
  const utc = Date.UTC(+m[1], m[2] - 1, +m[3], +m[4], +m[5], +(m[6] || 0));
  const offset = m[7] ? (m[7] === '-' ? -1 : 1) * (m[8] * 60 + +m[9]) * 60000 : 0;
  return utc - offset;
}

// The guides are large (12 MB) but flat, so a regex pass is much cheaper than a DOM
function parseGuide(xml, wanted) {
  const guide = new Map();
  for (const [, attrs, body] of xml.matchAll(/<programme\s([^>]*)>([\s\S]*?)<\/programme>/g)) {
    const attr = name => (new RegExp(`\\b${name}="([^"]*)"`).exec(attrs) || [])[1] || '';
    const tag = name => (new RegExp(`<${name}\\b[^>]*>([\\s\\S]*?)</${name}>`).exec(body) || [])[1];

    const channel = decodeEntities(attr('channel'));
    if (!wanted.has(channel)) continue;
    const start = parseTime(attr('start'));
    const stop = parseTime(attr('stop'));
    const title = cleanText(tag('title'));
    if (!title || !(stop > start)) continue;

    if (!guide.has(channel)) guide.set(channel, []);
    guide.get(channel).push({ start, stop, title, desc: cleanText(tag('desc')) });
  }
  for (const list of guide.values()) list.sort((a, b) => a.start - b.start);
  return guide;
}

async function refresh() {
  let delay = REFRESH_MS;
  try {
    const resp = await axios.get(SOURCE, { headers: HEADERS, timeout: 60000, responseType: 'arraybuffer' });
    let data = Buffer.from(resp.data);
    if (data[0] === 0x1f && data[1] === 0x8b) data = zlib.gunzipSync(data);
    const parsed = parseGuide(data.toString('utf8'), WANTED);
    if (!parsed.size) throw new Error('no programmes found');
    guide = parsed;
    console.log(`EPG: loaded ${parsed.size} channels from ${SOURCE}`);
  } catch (err) {
    // Keep serving the previous guide and try again later
    console.error(`EPG error (${SOURCE}):`, err.message);
    delay = RETRY_MS;
  }
  setTimeout(refresh, delay).unref();
}

// Loads the guide and keeps it fresh in the background; requests never wait for it.
function startEpg() {
  return refresh();
}

// Returns { now, next } for a site channel slug, or null if nothing is known to be on
function getNowNext(slug, at = Date.now()) {
  const key = channelKey(slug);
  const ids = Object.hasOwn(CHANNELS, key) ? CHANNELS[key] : [];
  for (const id of ids) {
    const list = guide.get(id);
    if (!list) continue;
    const now = list.findLast(p => p.start <= at && at < p.stop);
    if (now) return { now, next: list.find(p => p.start >= now.stop) || null };
  }
  return null;
}

const timeFormat = new Intl.DateTimeFormat('bg-BG', {
  hour: '2-digit', minute: '2-digit', hourCycle: 'h23', timeZone: 'Europe/Sofia',
});

function formatTime(ms) {
  const { hour, minute } = Object.fromEntries(timeFormat.formatToParts(ms).map(p => [p.type, p.value]));
  return `${hour}:${minute}`;
}

function formatRange(p) {
  return `${formatTime(p.start)}–${formatTime(p.stop)}`;
}

module.exports = { startEpg, getNowNext, formatTime, formatRange, parseGuide, parseTime };
