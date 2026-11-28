import { PRODUCT, UNFILED, META_FILE, assert, normalized, safeId, newId, digest, validateMeta, validateEntry, extractHtmlPages, editToken, titleFileBase, contentFileNames, compactSource, textFilePath, sourceLabel } from './core.js';

async function readFile(directory, name) { return (await (await directory.getFileHandle(name)).getFile()).text(); }
async function optionalFile(directory, name) {
  try { return await readFile(directory, name); }
  catch (error) { if (error.name === 'NotFoundError') return null; throw error; }
}
async function writeFile(directory, name, text) {
  const handle = await directory.getFileHandle(name, { create: true });
  let stream;
  try {
    stream = await handle.createWritable(); await stream.write(text); await stream.close();
    assert(await (await handle.getFile()).text() === text, '写入后核对失败，请重新读取文件夹确认。');
  } catch (error) { try { await stream?.abort(); } catch { /* Already closed. */ } throw error; }
}
async function removeIfPresent(directory, name, options) {
  try { await directory.removeEntry(name, options); }
  catch (error) { if (error.name !== 'NotFoundError') throw error; }
}
async function legacyContent(directory, record) {
  return record.content.storageId ? (await directory.getDirectoryHandle('content')).getDirectoryHandle(record.content.storageId) : directory;
}
async function directoryNames(directory) {
  const names = [];
  for await (const entry of directory.values()) names.push(entry.name);
  return names;
}
function recordOnly(entry) { const { original, externalChanged, ...record } = entry; return record; }
function pageIndex(original) { return extractHtmlPages(original).map(page => ({ label: page.label, kind: page.kind })); }
function plainPreview(original) {
  const escaped = original.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
  return `<pre style="white-space:pre-wrap">${escaped}</pre>`;
}

export async function directoryPermission(directory, { request = false } = {}) {
  const options = { mode: 'readwrite' };
  const permission = request ? directory.requestPermission(options) : directory.queryPermission(options);
  const message = request
    ? '浏览器未返回授权结果。请点“重新选择原文件夹”。'
    : '浏览器未返回文件夹权限。请重新选择原文件夹。';
  let timer;
  try {
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(message)), request ? 10000 : 4000);
    });
    return await Promise.race([permission, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

export class VaultStorage {
  constructor(environment = globalThis) {
    this.environment = environment; this.directory = null; this.meta = null;
    this.entries = []; this.issues = []; this.rootNames = []; this.queue = Promise.resolve();
    this.current = null; this.currentDirectory = null; this.pendingRead = null; this.readEpoch = 0;
  }
  get connected() { return Boolean(this.directory && this.meta); }
  get legacyCount() { return this.entries.filter(entry => entry.schemaVersion !== 5).length; }
  get pendingDeleteCount() { return this.meta?.deleted?.length || 0; }
  async permission(request = false) {
    if (!this.directory) return false;
    return await directoryPermission(this.directory) === 'granted' ||
      request && await directoryPermission(this.directory, { request: true }) === 'granted';
  }
  async attach(directory, initialize = true, { signal, onInitialize } = {}) {
    assert(directory?.kind === 'directory', '请选择一个文件夹。');
    signal?.throwIfAborted();
    assert(await directoryPermission(directory) === 'granted', '尚未获得读写权限。请重新选择原文件夹并允许读写。');
    signal?.throwIfAborted();
    let raw = await optionalFile(directory, META_FILE);
    signal?.throwIfAborted();
    if (raw === null) {
      assert(initialize, '找不到 tavern-vault.json。请重新选择原收藏文件夹的最外层。');
      let collision = false;
      try { await directory.getDirectoryHandle('items'); collision = true; } catch (error) { if (error.name !== 'NotFoundError') throw error; }
      assert(!collision, '此文件夹已有 items，但找不到 tavern-vault.json，无法确认归属。请检查是否选中了原收藏文件夹的最外层。');
      const meta = { product: PRODUCT, schemaVersion: 3, libraryId: newId(), revision: 0, createdAt: new Date().toISOString(),
        categories: [{ id: UNFILED, name: '未分类', folder: '未分类' }], entries: [], deleted: [] };
      raw = JSON.stringify(meta, null, 2);
      signal?.throwIfAborted();
      onInitialize?.();
      await (await directory.getDirectoryHandle('items', { create: true })).getDirectoryHandle('未分类', { create: true });
      await writeFile(directory, META_FILE, raw);
    }
    return this.loadIndex(directory, raw, signal);
  }
  async readOriginal(record, root = this.directory) {
    validateEntry(record, record.id);
    const items = await root.getDirectoryHandle('items');
    const directory = record.schemaVersion >= 4 ? await this.textDirectory(record, false, root) : await legacyContent(await items.getDirectoryHandle(record.id), record);
    return readFile(directory, record.content.originalFile);
  }
  async readRecord(record, root = this.directory) {
    const original = await this.readOriginal(record, root);
    const sha256 = await digest(original);
    if (record.schemaVersion < 4) assert(sha256 === record.content.originalSha256, '原文已变动，校验不一致');
    return record.schemaVersion >= 4 ? { ...record, original, content: { ...record.content, originalSha256: sha256, pages: pageIndex(original) } }
      : { ...record, original };
  }
  async load({ signal } = {}) {
    const directory = this.directory;
    assert(directory && await this.permission(), '文件夹需要重新授权。请重新选择原文件夹。');
    signal?.throwIfAborted();
    return this.loadIndex(directory, await readFile(directory, META_FILE), signal);
  }
  async loadIndex(directory, raw, signal) {
    signal?.throwIfAborted();
    const meta = validateMeta(JSON.parse(raw));
    const items = await directory.getDirectoryHandle('items');
    signal?.throwIfAborted();
    const records = [...(meta.entries || [])];
    const ignored = new Set([...records.map(entry => entry.id), ...(meta.deleted || []).map(item => item.entry.id)]);
    const issues = [];
    const rootNames = [];
    const categoryFolders = new Set(meta.categories.filter(category => category.folder).map(category => normalized(category.folder)));
    for await (const handle of items.values()) {
      signal?.throwIfAborted();
      rootNames.push(handle.name);
      if (handle.kind !== 'directory' || !safeId(handle.name) || ignored.has(handle.name) || categoryFolders.has(normalized(handle.name))) continue;
      try {
        const raw = await optionalFile(handle, 'entry.json');
        signal?.throwIfAborted();
        if (raw === null) continue;
        const entry = validateEntry(JSON.parse(raw), handle.name);
        assert(entry.schemaVersion < 4, 'TXT 收藏应登记在收藏库配置中。'); records.push(entry);
      } catch (error) {
        if (['AbortError', 'NotAllowedError', 'SecurityError'].includes(error.name)) throw error;
        issues.push({ id: handle.name, message: error.message });
      }
    }
    signal?.throwIfAborted();
    this.releaseEntry();
    this.directory = directory;
    this.meta = meta;
    this.entries = records.map(recordOnly).sort((a, b) => b.savedAt.localeCompare(a.savedAt));
    this.issues = issues;
    this.rootNames = rootNames;
    return this.entries;
  }
  releaseEntry() {
    this.readEpoch++; this.current = null; this.currentDirectory = null; this.pendingRead = null;
  }
  openEntry(id, { reload = false } = {}) {
    const record = this.entries.find(entry => entry.id === id);
    assert(record && safeId(id), '这条收藏已不存在，请重新读取文件夹。');
    const root = this.directory;
    const key = editToken(record);
    if (!reload && this.currentDirectory === root && this.current?.id === id && editToken(this.current) === key) return Promise.resolve(this.current);
    if (!reload && this.pendingRead?.root === root && this.pendingRead.id === id && this.pendingRead.key === key) return this.pendingRead.promise;
    this.releaseEntry(); const epoch = this.readEpoch;
    const promise = this.readRecord(record, root).then(entry => {
      if (epoch !== this.readEpoch || this.directory !== root) throw new DOMException('已取消读取。', 'AbortError');
      this.current = entry; this.currentDirectory = root;
      this.entries = this.entries.map(value => value.id === id ? recordOnly(entry) : value);
      return entry;
    }).finally(() => { if (this.pendingRead?.promise === promise) this.pendingRead = null; });
    this.pendingRead = { id, key, root, promise }; return promise;
  }
  matchesMetadata(entry, query) {
    const source = compactSource(entry.source);
    const category = this.meta?.categories.find(value => value.id === entry.categoryId)?.name || '';
    return normalized([entry.title, category, sourceLabel(entry.source), source.characterName].join('\n')).includes(normalized(query));
  }
  async searchContent(query, { categoryId = '*', signal, onProgress } = {}) {
    const needle = normalized(query); if (!needle) return { ids: [], scanned: 0, reads: 0, issues: [] };
    const root = this.directory;
    const records = this.entries.filter(entry => categoryId === '*' || entry.categoryId === categoryId);
    const result = { ids: [], scanned: 0, reads: 0, issues: [] };
    const active = () => { if (signal?.aborted || this.directory !== root) throw new DOMException('已停止全文搜索。', 'AbortError'); };
    for (const record of records) {
      active();
      if (this.matchesMetadata(record, needle)) result.ids.push(record.id);
      else {
        try {
          const original = await this.readOriginal(record, root); result.reads++; active();
          if (normalized(original).includes(needle)) result.ids.push(record.id);
        } catch (error) {
          if (['AbortError', 'NotAllowedError', 'SecurityError'].includes(error.name)) throw error;
          result.issues.push({ id: record.id, message: error.message || '无法读取' });
        }
      }
      result.scanned++; onProgress?.({ scanned: result.scanned, total: records.length, found: result.ids.length });
      if (result.scanned % 16 === 0) await new Promise(resolve => setTimeout(resolve, 0));
    }
    active(); return result;
  }
  mutate(action) {
    const run = async () => {
      assert(this.connected && await this.permission(), '请先连接收藏文件夹。如果需要重新授权，请重新选择原文件夹。');
      const execute = async () => { this.meta = validateMeta(JSON.parse(await readFile(this.directory, META_FILE))); return action(); };
      const locks = this.environment.navigator?.locks;
      return locks ? locks.request(`${PRODUCT}:${this.meta.libraryId}`, execute) : execute();
    };
    const result = this.queue.then(run, run); this.queue = result.catch(() => {}); return result;
  }
  async writeIndex(changes) {
    const next = { ...this.meta, schemaVersion: 3, entries: this.meta.entries || [], deleted: this.meta.deleted || [], ...changes, revision: this.meta.revision + 1 };
    validateMeta(next);
    const raw = JSON.stringify(next, null, 2);
    try { await writeFile(this.directory, META_FILE, raw); }
    catch (error) { if (await optionalFile(this.directory, META_FILE).catch(() => null) !== raw) throw error; }
    this.meta = next; return next;
  }
  categoryFolder(categoryId = UNFILED, newCategory = '') {
    const name = newCategory.trim();
    const category = name ? this.meta?.categories.find(value => normalized(value.name) === normalized(name)) || { name }
      : this.meta?.categories.find(value => value.id === categoryId) || { name: '未分类' };
    if (category.folder) return category.folder;
    const base = titleFileBase(category.name);
    const occupied = new Set([...this.rootNames, ...(this.meta?.categories || []).map(value => value.folder).filter(Boolean)].map(normalized));
    let folder = base; let index = 2;
    while (occupied.has(normalized(folder))) { assert(index < 100000, '同名分类目录过多，请换个分类名称。'); folder = `${base} (${index++})`; }
    return folder;
  }
  async ensureCategory({ categoryId = UNFILED, newCategory = '' } = {}) {
    const name = newCategory.trim(); assert(name.length <= 80, '分类名称最多 80 个字符。');
    let category = name ? this.meta.categories.find(value => normalized(value.name) === normalized(name))
      : this.meta.categories.find(value => value.id === categoryId);
    assert(category || name, '所选分类已经不存在，请重新选择。');
    const items = await this.directory.getDirectoryHandle('items');
    if (!category?.folder) {
      this.rootNames = await directoryNames(items);
      const folder = this.categoryFolder(category?.id || categoryId, name);
      category = { ...(category || { id: newId(), name }), folder };
      await this.writeIndex({ categories: [...this.meta.categories.filter(value => value.id !== category.id), category] });
    }
    await items.getDirectoryHandle(category.folder, { create: true });
    if (!this.rootNames.includes(category.folder)) this.rootNames.push(category.folder);
    return category.id;
  }
  addCategory(name) { return this.mutate(() => this.ensureCategory({ newCategory: name })); }
  previewFileName(title, entryId, targetFolder, fileNames = []) {
    const currentEntry = this.entries.find(entry => entry.id === entryId && entry.schemaVersion === 5);
    const folder = targetFolder ?? currentEntry?.content.folder ?? this.categoryFolder();
    const current = currentEntry?.content.folder === folder ? currentEntry.content.originalFile : null;
    if (current && title === currentEntry.title) return current;
    const base = titleFileBase(title); const name = `${base}.txt`;
    if (current && normalized(current) === normalized(name)) return current;
    const reserved = [...(this.meta?.entries || []), ...(this.meta?.deleted || []).map(item => item.entry)]
      .filter(entry => entry.schemaVersion >= 4).flatMap(entry => [textFilePath(entry), ...(entry.cleanup?.files || []).map(file => `${file.folder ? `${file.folder}/` : ''}${file.name}`)]);
    const occupied = new Set([...fileNames.map(name => `${folder}/${name}`), ...reserved].map(normalized));
    let index = 2; let candidate = name;
    while (occupied.has(normalized(`${folder}/${candidate}`))) { assert(index < 100000, '同名文件过多，请换个标题。'); candidate = `${base} (${index++}).txt`; }
    return candidate;
  }
  async fileNameForWrite(title, entryId, folder) {
    const current = this.entries.find(entry => entry.id === entryId && entry.schemaVersion === 5 && entry.content.folder === folder);
    if (current && (title === current.title || normalized(current.content.originalFile) === normalized(`${titleFileBase(title)}.txt`))) {
      return current.content.originalFile;
    }
    const target = await this.textDirectory({ content: { folder } });
    return this.previewFileName(title, entryId, folder, await directoryNames(target));
  }
  previewPath(title, { entryId, categoryId = UNFILED, newCategory = '' } = {}) {
    const folder = this.categoryFolder(categoryId, newCategory);
    return `${folder}/${this.previewFileName(title, entryId, folder)}`;
  }
  async textDirectory(record, create = false, root = this.directory) {
    const items = await root.getDirectoryHandle('items');
    return record.content.folder ? items.getDirectoryHandle(record.content.folder, { create }) : items;
  }
  async getRecord(id) {
    assert(safeId(id), '收藏编号无效。');
    assert(!(this.meta.deleted || []).some(item => item.entry.id === id), '这条收藏已经删除。');
    const indexed = this.meta.entries?.find(entry => entry.id === id);
    if (indexed) return this.readRecord(indexed);
    const item = await (await this.directory.getDirectoryHandle('items')).getDirectoryHandle(id);
    return this.readRecord(validateEntry(JSON.parse(await readFile(item, 'entry.json')), id));
  }
  checkExpected(entry, options) {
    if (options.expectedLibraryId != null) assert(options.expectedLibraryId === this.meta.libraryId, '操作期间更换了收藏库，尚未保存。请连接原收藏文件夹后重试。');
    if (options.expectedToken != null) assert(options.expectedToken === editToken(entry), '这条收藏已在别处修改，请取消并重新读取；当前草稿尚未保存。');
  }
  async makeTextEntry(entry, original, title, filename, categoryId = entry.categoryId) {
    const now = new Date().toISOString();
    const record = { ...recordOnly(entry), schemaVersion: 5, title, categoryId, updatedAt: now,
      source: compactSource(entry.source), content: { folder: this.categoryFolder(categoryId), originalFile: filename, originalSha256: await digest(original), pages: pageIndex(original), warnings: [] } };
    const cleanup = entry.schemaVersion >= 4 ? entry.cleanup && { ...entry.cleanup, files: [...entry.cleanup.files] }
      : { files: [], legacy: recordOnly(entry) };
    if (entry.schemaVersion >= 4 && textFilePath(record) !== textFilePath(entry)) {
      record.cleanup = cleanup || { files: [] };
      record.cleanup.files.push({ name: entry.content.originalFile, ...(entry.content.folder ? { folder: entry.content.folder } : {}), sha256: entry.content.originalSha256 });
    } else if (cleanup) record.cleanup = cleanup;
    else delete record.cleanup;
    validateEntry(record, record.id); return record;
  }
  async writeRecord(record, original, newFile, writeBody = true) {
    const items = await this.textDirectory(record, true);
    try {
      if (writeBody) await writeFile(items, record.content.originalFile, original);
      const entries = [...(this.meta.entries || []).filter(entry => entry.id !== record.id), record];
      await this.writeIndex({ entries });
    } catch (error) {
      if (newFile) {
        // Remove only the new file created for this attempt, never an existing user file.
        const disk = await optionalFile(this.directory, META_FILE).catch(() => null);
        let committed = false;
        try { committed = JSON.parse(disk)?.entries?.some(entry => entry.id === record.id && textFilePath(entry) === textFilePath(record)); } catch { /* Unknown result: keep the file. */ }
        if (disk && !committed) {
          const value = await optionalFile(items, record.content.originalFile).catch(() => null);
          if (value === '' || value === original) await removeIfPresent(items, record.content.originalFile).catch(() => {});
        }
      } else if (writeBody) {
        const value = await optionalFile(items, record.content.originalFile).catch(() => null);
        if (value === original) throw new Error('正文已写入 TXT，但收藏记录更新失败。请重新读取，打开编辑后再次确认保存以补全记录。', { cause: error });
      }
      throw error;
    }
    let active = record; let cleanupPending = false;
    if (record.cleanup) { try { active = await this.finishCleanup(record); } catch { cleanupPending = true; } }
    const entry = { ...active, original };
    this.entries = [recordOnly(entry), ...this.entries.filter(item => item.id !== entry.id)].sort((a, b) => b.savedAt.localeCompare(a.savedAt));
    this.releaseEntry(); this.current = entry; this.currentDirectory = this.directory;
    return { entry, cleanupPending };
  }
  save(draft, options) {
    return this.mutate(async () => {
      assert(typeof draft.original === 'string', '收藏草稿缺少原文。'); await this.load();
      const source = compactSource(draft.source); const hash = await digest(draft.original);
      const candidates = this.entries.filter(entry => { const other = compactSource(entry.source); return entry.content.originalSha256 === hash &&
        other.chatId === source.chatId && other.characterName === source.characterName && other.messageId === source.messageId; });
      for (const candidate of candidates) {
        try {
          const entry = await this.readRecord(candidate);
          if (entry.content.originalSha256 === hash) return { entry, duplicate: true };
        } catch (error) { if (['NotAllowedError', 'SecurityError'].includes(error.name)) throw error; }
      }
      const title = String(options.title || '').trim(); assert(title && title.length <= 160, '请填写标题，最多 160 个字符。');
      const categoryId = await this.ensureCategory(options); const now = new Date().toISOString();
      const folder = this.categoryFolder(categoryId);
      const record = { schemaVersion: 5, id: newId(), title, categoryId, savedAt: now, updatedAt: now, source,
        content: { folder, originalFile: await this.fileNameForWrite(title, null, folder), originalSha256: hash, pages: pageIndex(draft.original), warnings: [] } };
      validateEntry(record, record.id);
      return { ...await this.writeRecord(record, draft.original, true), duplicate: false };
    });
  }
  edit(id, options) {
    return this.mutate(async () => {
      const entry = await this.getRecord(id); this.checkExpected(entry, options);
      const title = String(options.title || '').trim(); assert(title && title.length <= 160, '请填写标题，最多 160 个字符。');
      const categoryId = await this.ensureCategory(options);
      const folder = this.categoryFolder(categoryId);
      const filename = await this.fileNameForWrite(title, id, folder);
      const next = await this.makeTextEntry(entry, entry.original, title, filename, categoryId);
      const moving = entry.schemaVersion !== 5 || textFilePath(next) !== textFilePath(entry);
      return (await this.writeRecord(next, entry.original, moving, moving)).entry;
    });
  }
  async updateContent(id, original, options = {}) {
    assert(options.confirmed === true, '尚未确认保存，磁盘内容未修改。');
    assert(typeof original === 'string' && original.trim(), '收藏内容不能为空。');
    return this.mutate(async () => {
      assert(options.expectedLibraryId === this.meta.libraryId, '编辑期间更换了收藏库，尚未保存。');
      const entry = await this.getRecord(id); this.checkExpected(entry, options);
      const indexed = this.meta.entries?.find(item => item.id === id);
      if (original === entry.original && (!indexed || indexed.content.originalSha256 === entry.content.originalSha256)) return { entry, unchanged: true, cleanupPending: Boolean(entry.cleanup) };
      await this.ensureCategory({ categoryId: entry.categoryId });
      const folder = this.categoryFolder(entry.categoryId);
      const filename = await this.fileNameForWrite(entry.title, id, folder);
      const next = await this.makeTextEntry(entry, original, entry.title, filename); next.editedAt = new Date().toISOString();
      const moving = entry.schemaVersion !== 5 || textFilePath(next) !== textFilePath(entry);
      return { ...await this.writeRecord(next, original, moving, original !== entry.original || moving), unchanged: false };
    });
  }
  async removeLegacy(record) {
    const items = await this.directory.getDirectoryHandle('items'); let item;
    try { item = await items.getDirectoryHandle(record.id); } catch (error) { if (error.name === 'NotFoundError') return; throw error; }
    const marker = await optionalFile(item, 'entry.json');
    if (marker) assert(editToken(validateEntry(JSON.parse(marker), record.id)) === editToken(record), '旧收藏已变化，已停止清理，请重新读取。');
    const cleanFiles = async (directory, names, verify = true) => {
      const text = await optionalFile(directory, names.originalFile);
      if (verify && text !== null) assert(await digest(text) === record.content.originalSha256, '旧 TXT 已被外部修改，已保留，请检查文件夹。');
      await removeIfPresent(directory, names.originalFile); await removeIfPresent(directory, names.renderedFile);
      let pages;
      try { pages = await directory.getDirectoryHandle('pages'); } catch (error) { if (error.name !== 'NotFoundError') throw error; }
      if (pages) {
        for (const name of names.pageFiles) await removeIfPresent(pages, name.slice(6));
        let empty = true; for await (const handle of pages.values()) { empty = false; break; }
        if (empty) await removeIfPresent(directory, 'pages');
      }
    };
    if (!record.content.storageId) await cleanFiles(item, contentFileNames(record.content.fileBase, record.content.pages.length));
    if (record.cleanup?.legacyPageCount >= 0) await cleanFiles(item, contentFileNames(record.cleanup.legacyFileBase, record.cleanup.legacyPageCount), false);
    let content;
    try { content = await item.getDirectoryHandle('content'); } catch (error) { if (error.name !== 'NotFoundError') throw error; }
    if (content) {
      for await (const directory of content.values()) {
        if (directory.kind !== 'directory' || !safeId(directory.name)) continue;
        const raw = await optionalFile(directory, '.owned.json'); let owner;
        try { owner = JSON.parse(raw); } catch { continue; }
        if (owner?.product === PRODUCT && owner.entryId === record.id && owner.storageId === directory.name) {
          if (directory.name === record.content.storageId) {
            const original = await optionalFile(directory, record.content.originalFile);
            if (original !== null) assert(await digest(original) === record.content.originalSha256, '旧内容已被外部修改，已停止清理。');
          }
          await content.removeEntry(directory.name, { recursive: true });
        }
      }
      let empty = true; for await (const handle of content.values()) { empty = false; break; }
      if (empty) await item.removeEntry('content');
    }
    for await (const handle of item.values()) assert(handle.name === 'entry.json', '旧目录内有额外文件，已保留；请自行检查后重试清理。');
    await removeIfPresent(item, 'entry.json'); await items.removeEntry(record.id);
  }
  async removeTextFiles(entry, includeCurrent = false) {
    const files = [...(entry.cleanup?.files || [])];
    if (includeCurrent) files.push({ name: entry.content.originalFile, ...(entry.content.folder ? { folder: entry.content.folder } : {}), sha256: entry.content.originalSha256 });
    for (const file of files) {
      const path = `${file.folder ? `${file.folder}/` : ''}${file.name}`;
      assert(!(this.meta.entries || []).some(other => normalized(textFilePath(other)) === normalized(path)), '文件仍被收藏引用，已停止清理。');
      let directory;
      try { directory = await this.textDirectory({ content: { folder: file.folder } }); }
      catch (error) { if (error.name === 'NotFoundError') continue; throw error; }
      const original = await optionalFile(directory, file.name);
      if (original !== null) { assert(await digest(original) === file.sha256, '文件已被外部修改，已停止清理，请检查后重试。'); await directory.removeEntry(file.name); }
    }
    if (entry.cleanup?.legacy) await this.removeLegacy(entry.cleanup.legacy);
  }
  async finishCleanup(record) {
    if (!record.cleanup) return record;
    await this.removeTextFiles(record);
    const clean = { ...record }; delete clean.cleanup;
    await this.writeIndex({ entries: this.meta.entries.map(entry => entry.id === record.id ? clean : entry) }); return clean;
  }
  cleanupContent(id) {
    return this.mutate(async () => {
      const entry = await this.getRecord(id);
      assert(entry.schemaVersion >= 4, '请先把旧收藏整理为分类 TXT。');
      const clean = await this.finishCleanup(recordOnly(entry));
      this.entries = this.entries.map(value => value.id === id ? clean : value);
      if (this.current?.id === id) this.current = { ...clean, original: entry.original };
      return clean;
    });
  }
  async migrate(options = {}) {
    assert(options.confirmed === true, '尚未确认整理，文件未修改。');
    return this.mutate(async () => {
      assert(options.expectedLibraryId === this.meta.libraryId, '整理期间更换了收藏库，已停止。');
      await this.load(); const ids = this.entries.filter(entry => entry.schemaVersion !== 5).map(entry => entry.id);
      let converted = 0; let cleanupPending = 0;
      for (const id of ids) {
        const entry = await this.getRecord(id); await this.ensureCategory({ categoryId: entry.categoryId });
        const folder = this.categoryFolder(entry.categoryId);
        const filename = await this.fileNameForWrite(entry.title, id, folder);
        const next = await this.makeTextEntry(entry, entry.original, entry.title, filename);
        const result = await this.writeRecord(next, entry.original, true); converted++;
        if (result.cleanupPending) cleanupPending++;
      }
      return { converted, cleanupPending };
    });
  }
  async delete(id, options = {}) {
    assert(options.confirmed === true, '尚未确认删除，本地文件未修改。');
    return this.mutate(async () => {
      assert(options.expectedLibraryId === this.meta.libraryId, '删除期间更换了收藏库，已停止。');
      let entry;
      try { entry = await this.getRecord(id); }
      catch (error) {
        if (error.name !== 'NotFoundError') throw error;
        entry = this.meta.entries?.find(value => value.id === id) || this.entries.find(value => value.id === id);
        assert(entry, '这条收藏已不存在，请重新读取文件夹。');
      }
      this.checkExpected(entry, options);
      await this.writeIndex({ entries: (this.meta.entries || []).filter(item => item.id !== id),
        deleted: [...(this.meta.deleted || []), { entry: recordOnly(entry), deletedAt: new Date().toISOString() }] });
      this.entries = this.entries.filter(item => item.id !== id);
      if (this.current?.id === id || this.pendingRead?.id === id) this.releaseEntry();
      await this.finishDeletions();
      return { cleanupPending: this.pendingDeleteCount > 0 };
    });
  }
  async finishDeletions() {
    for (const tombstone of [...(this.meta.deleted || [])]) {
      try {
        if (tombstone.entry.schemaVersion >= 4) await this.removeTextFiles(tombstone.entry, true);
        else await this.removeLegacy(tombstone.entry);
        await this.writeIndex({ deleted: this.meta.deleted.filter(item => item.entry.id !== tombstone.entry.id) });
      } catch { /* Keep the pending operation visible for an explicit retry. */ }
    }
  }
  retryDeletions() { return this.mutate(async () => { await this.finishDeletions(); return this.pendingDeleteCount; }); }
  async readPage(entry, index = -1) {
    validateEntry(entry, entry.id);
    entry = await this.openEntry(entry.id);
    if (entry.schemaVersion >= 4) {
      const original = entry.original;
      if (index === -1) return plainPreview(original);
      const pages = extractHtmlPages(original); assert(Number.isInteger(index) && index >= 0 && index < pages.length, '页面编号无效。'); return pages[index].html;
    }
    const item = await (await this.directory.getDirectoryHandle('items')).getDirectoryHandle(entry.id);
    const directory = await legacyContent(item, entry);
    if (index === -1) return readFile(directory, entry.content.renderedFile);
    assert(Number.isInteger(index) && index >= 0 && index < entry.content.pages.length, '页面编号无效。');
    return readFile(await directory.getDirectoryHandle('pages'), entry.content.pages[index].file.slice(6));
  }
}

export class DirectoryMemory {
  constructor(environment) { this.environment = environment; }
  access(mode, action) {
    return new Promise((resolve, reject) => {
      let db, transaction, finished = false;
      const finish = (error, result) => {
        if (finished) return;
        finished = true;
        clearTimeout(timeout);
        db?.close();
        if (error) reject(error);
        else resolve(result);
      };
      const fail = error => {
        try { transaction?.abort(); } catch { /* The transaction may already be closed. */ }
        finish(error || new Error('无法记住文件夹。'));
      };
      const timeout = setTimeout(() => fail(new Error('浏览器记住目录的操作超时。')), 4000);
      let request;
      try { request = this.environment.indexedDB.open(`${PRODUCT}-directory`, 1); }
      catch (error) { fail(error); return; }
      request.onblocked = () => fail(new Error('浏览器的目录记忆被占用。'));
      request.onerror = () => fail(request.error);
      request.onupgradeneeded = () => {
        if (finished) { request.transaction?.abort(); return; }
        request.result.createObjectStore('preferences');
      };
      request.onsuccess = () => {
        db = request.result;
        if (finished) { db.close(); return; }
        db.onversionchange = () => db.close();
        try {
          transaction = db.transaction('preferences', mode);
          const operation = action(transaction.objectStore('preferences'));
          transaction.oncomplete = () => finish(null, operation.result);
          transaction.onerror = () => fail(transaction.error);
          transaction.onabort = () => fail(transaction.error);
        } catch (error) { fail(error); }
      };
    });
  }
  get() { return this.access('readonly', store => store.get('directory')); }
  set(directory) { return this.access('readwrite', store => store.put(directory, 'directory')); }
}
