/**
 * İçeriğinin kullanılmasını yazılı olarak istemeyen yayıncılar.
 * Bu alan adlarına istek atılmaz, haberleri hiçbir listeye veya kayda alınmaz.
 * Kaynak listesi panelden yeniden eklense bile engel geçerlidir.
 */
const BLOCKED_HOST_RE = /(^|[/.@])sabirgazetesi(com)?\./i;
const BLOCKED_NAME_RE = /sab[ıiİI]r\s*gazetesi/i;

const isBlockedUrl = (url) => BLOCKED_HOST_RE.test(String(url || ''));
const isBlockedName = (name) => BLOCKED_NAME_RE.test(String(name || ''));

function isBlockedNewsItem(item) {
  if (!item) return false;
  const images = Array.isArray(item.images) ? item.images : [];
  return (
    isBlockedName(item.sourceName || item.source_name) ||
    [item.sourceUrl, item.source_url, item.imageUrl, item.image_url, ...images].some(isBlockedUrl)
  );
}

const isBlockedSource = (src) => isBlockedUrl(src?.url) || isBlockedName(src?.name);

module.exports = { isBlockedUrl, isBlockedName, isBlockedNewsItem, isBlockedSource };
