let storage;

function configure(localStorage) {
  storage = localStorage;
}

module.exports = {
  configure,
  origin: () => storage.origin,
  request: (path, options) => storage.request(path, options),
  thumbnailUrl: (url) => storage.thumbnailUrl(url),
  put: (bucket, key, bytes, mime, { upsert }) => storage.put(bucket, key, bytes, mime, upsert),
};
