(() => {
  'use strict';

  /* ============================================================
   * 家庭菜谱 · app.js
   * ------------------------------------------------------------
   * 纯前端实现，没有后端：
   *   - 菜谱文字保存在 localStorage
   *   - 图片以 Blob 形式保存在 IndexedDB，按菜谱 id 关联
   * 页面先展示已有菜谱；添加 / 编辑菜谱都通过弹窗完成。
   *
   * 【数据字段】
   *   name         菜名
   *   ingredients  食材数组 [{ name, amount }]
   *   seasonings   配料数组 [{ name, amount }]（选填，旧数据默认 []）
   *   steps        步骤字符串数组
   *   tags         标签字符串数组
   *   tips         做饭心得（选填，没有时为空字符串）
   *   cookCount    已经做过的次数
   *   id           菜谱唯一 id（删除、编辑、关联图片、同步去重都用它）
   *   createdAt    创建时间
   *   updated_at   最后更新时间（同步合并时以较新的为准）
   *
   * 图片不在 localStorage 里。每张图都压缩后以 Blob 存入 IndexedDB 的 images
   * 对象仓库，key 就是菜谱 id。页面渲染时用 URL.createObjectURL 生成临时地址。
   *
   * 【数据读写位置】
   *   1. STORAGE_KEY    localStorage 的键名（换键名等于换一套数据）
   *   2. loadRecipes()  页面初始化时读取数据
   *   3. saveRecipes()  新增 / 编辑 / 删除 / 记录次数时，把整个数组写回 localStorage
   *   4. 标了「★ 数据写入」的调用处：handleFormSubmit() / deleteRecipe() / incrementCookCount()
   *   5. 图片数据读写：openImageDb() / idbGetImage() / idbPutImage() / idbDeleteImage()
   *   6. 局域网同步：文件后半部分的同步区域（sync 相关函数）
   *
   * 【以后加字段时，通常要同步改这几处】
   *   - normalizeRecipe()   读取时整理数据形状（同时负责兼容旧数据）
   *   - readPairRows() / readSteps() / handleFormSubmit()   表单读取与提交
   *   - buildRecipeCard() / buildRecipeExpandedPanel() / renderRecipeDetail()   列表与详情展示
   *   - matchesSearch()   搜索范围
   *
   * 【图片说明】
   * 选中的图片会用 squish-image 压缩到长边不超过 1200px、质量 0.7，
   * 结果是一个 Blob，再以菜谱 id 为 key 存入 IndexedDB。旧版本留在
   * localStorage 里的 Base64 图片会在首次加载时自动迁移到 IndexedDB。
   * localStorage 从此只保存文字，不会为了同步再塞入 Base64 图片。
   *
   * 所有用户输入都通过 textContent 写进页面，不拼接 HTML。
   * ============================================================ */

  /* ============================================================
   * 一、数据层：localStorage 读写
   * ============================================================ */

  const STORAGE_KEY = 'familyMenu.recipes.v1';

  // 图片压缩参数：长边最多 1200px、质量 0.7。
  const MAX_IMAGE_EDGE = 1200;
  const IMAGE_QUALITY = 0.7;
  const MAX_IMAGE_FILE_SIZE = 20 * 1024 * 1024; // 原图超过 20MB 就不处理了
  // 旧版本存在 localStorage 里的图片格式（只用于一次性迁移）。
  const LEGACY_IMAGE_PATTERN = /^data:image\/(?:jpeg|webp|png);base64,/;

  // 图片 IndexedDB：数据库名 / 版本 / 对象仓库名。值就是 Blob，key 是菜谱 id。
  const IMAGE_DB_NAME = 'family-menu-images';
  const IMAGE_DB_VERSION = 1;
  const IMAGE_STORE_NAME = 'images';

  // 旧数据没有 updated_at 时使用的时间，保证同步时会被较新的数据覆盖。
  const MIN_UPDATED_AT = '1970-01-01T00:00:00.000Z';

  /**
   * 从 localStorage 读取菜谱原始数组。
   * 读取失败（没有数据、JSON 损坏、存储不可用）时返回空数组，保证页面还能正常打开。
   */
  function loadRecipes() {
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      if (raw === null) return [];

      const parsed = JSON.parse(raw);
      if (!Array.isArray(parsed)) {
        console.warn('localStorage 中的菜谱数据不是数组，已忽略。');
        return [];
      }
      return parsed;
    } catch (error) {
      console.warn('读取菜谱失败，将按空列表处理：', error);
      return [];
    }
  }

  /**
   * 把菜谱数组写回 localStorage。
   * 返回 true 表示保存成功，false 表示失败（浏览器禁用了存储或空间已满）。
   */
  function saveRecipes(nextRecipes) {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(nextRecipes));
      return true;
    } catch (error) {
      console.error('保存菜谱失败：', error);
      return false;
    }
  }

  /* ============================================================
   * 二、DOM 引用与页面状态
   * ============================================================ */

  const form = document.getElementById('recipe-form');
  const nameInput = document.getElementById('recipe-name');
  const tagsInput = document.getElementById('recipe-tags');
  const tipsInput = document.getElementById('recipe-tips');
  const ingredientList = document.getElementById('ingredient-list');
  const seasoningList = document.getElementById('seasoning-list');
  const stepList = document.getElementById('step-list');
  const addIngredientButton = document.getElementById('add-ingredient');
  const addSeasoningButton = document.getElementById('add-seasoning');
  const addStepButton = document.getElementById('add-step');
  const formError = document.getElementById('form-error');
  const submitButton = form.querySelector('button[type="submit"]');

  // 添加 / 编辑菜谱弹窗
  const formDialog = document.getElementById('recipe-form-dialog');
  const recipeFormTitle = document.getElementById('recipe-form-title');
  const formDialogScroll = formDialog.querySelector('.form-dialog-scroll');
  const openAddRecipeButton = document.getElementById('open-add-recipe');
  const closeRecipeFormButton = document.getElementById('close-recipe-form');
  const cancelRecipeFormButton = document.getElementById('cancel-recipe-form');

  // 成品图相关元素
  const recipeImageInput = document.getElementById('recipe-image');
  const imagePreview = document.getElementById('image-preview');
  const imagePreviewImg = document.getElementById('image-preview-img');
  const removeImageButton = document.getElementById('remove-image');
  const imageError = document.getElementById('image-error');
  const imageStatus = document.getElementById('image-status');

  // 搜索与列表相关元素
  const recipeList = document.getElementById('recipe-list');
  const emptyState = document.getElementById('empty-state');
  const emptyMark = document.getElementById('empty-mark');
  const emptyTitle = document.getElementById('empty-title');
  const emptyText = document.getElementById('empty-text');
  const emptyAction = document.getElementById('empty-action');
  const recipeCount = document.getElementById('recipe-count');
  const searchInput = document.getElementById('recipe-search');
  const clearSearchButton = document.getElementById('clear-search');
  const recipesHint = document.getElementById('recipes-hint');

  // 详情弹窗
  const detailDialog = document.getElementById('recipe-detail');
  const detailContent = document.getElementById('detail-content');
  const detailCloseButton = document.getElementById('detail-close');

  // 局域网同步
  const syncStartButton = document.getElementById('sync-start');
  const syncJoinButton = document.getElementById('sync-join');
  const syncDialog = document.getElementById('sync-dialog');
  const syncContent = document.getElementById('sync-content');
  const syncCloseButton = document.getElementById('sync-close');

  const toast = document.getElementById('toast');

  // 页面启动时读取一次；之后界面都根据内存里的 recipes 渲染，每次增删改都会写回 localStorage。
  // 旧菜谱没有 cookCount / seasonings / updated_at 等字段也没关系，读取时会补默认值。
  let recipes = [];

  // 搜索关键词（输入框的原始内容）
  let searchQuery = '';

  // 列表里当前展开了的菜谱 id；刷新页面后全部回到折叠状态。
  const expandedRecipeIds = new Set();

  // null 表示「添加菜谱」；有值时表示正在编辑这道菜（菜谱 id）。
  let editingRecipeId = null;

  // 表单里当前选好、但还没有保存的图片 Blob（已经压缩过）。
  let pendingImageBlob = null;
  // 表单预览用的 object URL，替换 / 关闭时要 revoke。
  let pendingImagePreviewUrl = '';
  // 编辑菜谱时，用户是否真的换了图 / 删了图。没动过就不要重写 IndexedDB。
  let pendingImageDirty = false;
  // 图片是否正在压缩中（期间禁用保存按钮，避免图片还没处理完就提交）。
  let imageProcessing = false;
  // 是否正在写入存储（异步操作期间禁用保存，避免重复提交）。
  let formSaving = false;
  // 每次选图递增，用来丢弃已经过期的异步处理结果（连续换图时尤其重要）。
  let imageRequestToken = 0;

  // 图片的 Blob 与页面展示用的 object URL，都以菜谱 id 为 key。
  const imageBlobs = new Map();
  const imageUrls = new Map();
  let imageDbPromise = null;

  // 当前同步会话；关闭弹窗 / 重新开始时置空，异步回调会用它判断自己是否已经过期。
  let syncSession = null;
  let currentSyncMode = null;

  let toastTimer = null;

  /* ============================================================
   * 三、通用工具
   * ============================================================ */

  function createId() {
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
      return crypto.randomUUID();
    }
    return `recipe-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
  }

  /** 把「名称 + 用量」数组整理成干净的对象数组（食材、配料共用）。 */
  function normalizePairItems(rawItems) {
    return (Array.isArray(rawItems) ? rawItems : [])
      .filter((item) => item && typeof item === 'object')
      .map((item) => ({
        name: typeof item.name === 'string' ? item.name.trim() : '',
        amount: typeof item.amount === 'string' ? item.amount.trim() : '',
      }))
      .filter((item) => item.name || item.amount);
  }

  /** 只接受能被 Date.parse 识别的时间字符串。 */
  function normalizeTime(value) {
    if (typeof value !== 'string') return '';
    return Number.isNaN(Date.parse(value)) ? '' : value;
  }

  function recipeTime(recipe) {
    const timestamp = Date.parse(recipe && recipe.updated_at ? recipe.updated_at : '');
    return Number.isNaN(timestamp) ? 0 : timestamp;
  }

  /** 读取 localStorage 后，把每条数据整理成页面能安全使用的形状；旧数据缺少的新字段会补默认值。 */
  function normalizeRecipe(raw) {
    const source = raw && typeof raw === 'object' ? raw : {};

    const ingredients = normalizePairItems(source.ingredients);
    const seasonings = normalizePairItems(source.seasonings);

    const steps = (Array.isArray(source.steps) ? source.steps : [])
      .filter((step) => typeof step === 'string')
      .map((step) => step.trim())
      .filter(Boolean);

    const tags = Array.from(
      new Set(
        (Array.isArray(source.tags) ? source.tags : [])
          .filter((tag) => typeof tag === 'string')
          .map((tag) => tag.trim())
          .filter(Boolean)
      )
    );

    // 制作次数：旧数据默认 0，只接受非负整数。
    const numericCookCount = Number(source.cookCount);
    const cookCount =
      Number.isFinite(numericCookCount) && numericCookCount > 0
        ? Math.floor(numericCookCount)
        : 0;

    const tips = typeof source.tips === 'string' ? source.tips.trim() : '';
    const createdAt = normalizeTime(source.createdAt);
    // 新字段统一叫 updated_at；也兼容可能存在的 updatedAt，最后用 createdAt 兜底。
    const updatedAt =
      normalizeTime(source.updated_at) ||
      normalizeTime(source.updatedAt) ||
      createdAt ||
      MIN_UPDATED_AT;

    return {
      id: typeof source.id === 'string' && source.id.trim() ? source.id : createId(),
      name: typeof source.name === 'string' ? source.name.trim() : '',
      ingredients,
      seasonings,
      steps,
      tags,
      tips,
      cookCount,
      createdAt,
      updated_at: updatedAt,
    };
  }

  /** 创建一个元素；用 textContent 写入文字，避免把用户输入当成 HTML 解析。 */
  function createElement(tagName, className, text) {
    const element = document.createElement(tagName);
    if (className) element.className = className;
    if (text !== undefined) element.textContent = text;
    return element;
  }

  /** 把逗号分隔的标签文本转成去重后的数组，中英文逗号都支持。 */
  function parseTags(rawValue) {
    const seen = new Set();
    return rawValue
      .split(/[,，]/)
      .map((tag) => tag.trim())
      .filter((tag) => {
        if (!tag || seen.has(tag)) return false;
        seen.add(tag);
        return true;
      });
  }

  /** 搜索用的文本归一化：统一大小写和全角/半角字符。 */
  function normalizeForSearch(value) {
    return String(value).normalize('NFKC').toLowerCase();
  }

  /** 把搜索框内容拆成关键词；用空格分隔多个关键词时，需要同时匹配。 */
  function getSearchTokens() {
    return normalizeForSearch(searchQuery)
      .trim()
      .split(/\s+/)
      .filter(Boolean);
  }

  /** 搜索范围：菜名、食材名称与用量、配料名称与用量、标签、步骤、做饭心得。 */
  function matchesSearch(recipe, tokens) {
    if (tokens.length === 0) return true;

    const searchableText = normalizeForSearch(
      [
        recipe.name,
        ...recipe.ingredients.flatMap((item) => [item.name, item.amount]),
        ...recipe.seasonings.flatMap((item) => [item.name, item.amount]),
        ...recipe.tags,
        ...recipe.steps,
        recipe.tips,
      ].join('\n')
    );

    return tokens.every((token) => searchableText.includes(token));
  }

  /** 两个弹窗共用：只要还有弹窗打开，就锁住页面滚动。 */
  function syncBodyDialogState() {
    const anyDialogOpen = document.querySelector('dialog[open]') !== null;
    document.body.classList.toggle('dialog-open', anyDialogOpen);
  }

  /* ============================================================
   * 四、图片存储：压缩、IndexedDB、object URL
   * ============================================================ */

  /** 打开图片数据库；对象仓库的 key 是菜谱 id，value 是 Blob。 */
  function openImageDb() {
    if (!('indexedDB' in window)) {
      return Promise.reject(new Error('当前浏览器不支持 IndexedDB'));
    }

    if (!imageDbPromise) {
      imageDbPromise = new Promise((resolve, reject) => {
        const request = indexedDB.open(IMAGE_DB_NAME, IMAGE_DB_VERSION);

        request.onupgradeneeded = () => {
          const db = request.result;
          if (!db.objectStoreNames.contains(IMAGE_STORE_NAME)) {
            db.createObjectStore(IMAGE_STORE_NAME);
          }
        };
        request.onsuccess = () => {
          const db = request.result;
          db.onversionchange = () => {
            db.close();
            imageDbPromise = null;
          };
          resolve(db);
        };
        request.onerror = () => reject(request.error || new Error('无法打开图片数据库'));
        request.onblocked = () => reject(new Error('图片数据库被其他页面占用，请关闭其他标签页后重试'));
      }).catch((error) => {
        imageDbPromise = null;
        throw error;
      });
    }

    return imageDbPromise;
  }

  async function idbGetImage(recipeId) {
    const db = await openImageDb();
    return new Promise((resolve, reject) => {
      const transaction = db.transaction(IMAGE_STORE_NAME, 'readonly');
      const request = transaction.objectStore(IMAGE_STORE_NAME).get(recipeId);
      request.onsuccess = () => {
        resolve(request.result instanceof Blob ? request.result : null);
      };
      request.onerror = () => reject(request.error || new Error('读取图片失败'));
    });
  }

  async function idbPutImage(recipeId, blob) {
    if (!(blob instanceof Blob)) throw new TypeError('图片数据必须是 Blob');
    const db = await openImageDb();
    return new Promise((resolve, reject) => {
      const transaction = db.transaction(IMAGE_STORE_NAME, 'readwrite');
      transaction.oncomplete = () => resolve();
      transaction.onerror = () => reject(transaction.error || new Error('保存图片失败'));
      transaction.onabort = () => reject(transaction.error || new Error('保存图片被中断'));
      transaction.objectStore(IMAGE_STORE_NAME).put(blob, recipeId);
    });
  }

  async function idbDeleteImage(recipeId) {
    const db = await openImageDb();
    return new Promise((resolve, reject) => {
      const transaction = db.transaction(IMAGE_STORE_NAME, 'readwrite');
      transaction.oncomplete = () => resolve();
      transaction.onerror = () => reject(transaction.error || new Error('删除图片失败'));
      transaction.onabort = () => reject(transaction.error || new Error('删除图片被中断'));
      transaction.objectStore(IMAGE_STORE_NAME).delete(recipeId);
    });
  }

  async function idbGetAllImages() {
    const db = await openImageDb();
    return new Promise((resolve, reject) => {
      const transaction = db.transaction(IMAGE_STORE_NAME, 'readonly');
      const store = transaction.objectStore(IMAGE_STORE_NAME);
      const keysRequest = store.getAllKeys();
      const valuesRequest = store.getAll();
      let keys;
      let values;

      keysRequest.onsuccess = () => { keys = keysRequest.result; };
      valuesRequest.onsuccess = () => { values = valuesRequest.result; };
      transaction.oncomplete = () => {
        const entries = [];
        if (Array.isArray(keys) && Array.isArray(values)) {
          for (let index = 0; index < Math.min(keys.length, values.length); index += 1) {
            if (values[index] instanceof Blob) {
              entries.push({ id: keys[index], blob: values[index] });
            }
          }
        }
        resolve(entries);
      };
      transaction.onerror = () => reject(transaction.error || new Error('读取图片列表失败'));
      transaction.onabort = () => reject(transaction.error || new Error('读取图片列表被中断'));
    });
  }

  /** 把旧的 data URL 还原成 Blob（只在一次性迁移旧图片时使用）。 */
  async function dataUrlToBlob(dataUrl) {
    const response = await fetch(dataUrl);
    if (!response.ok) throw new Error('旧图片数据无效');
    return response.blob();
  }

  /**
   * 用 squish-image 压缩图片：长边最多 MAX_IMAGE_EDGE、质量 IMAGE_QUALITY。
   * 返回 Blob（优先 WebP；浏览器不支持 WebP 编码时退回 JPEG）。
   */
  async function compressImageBlob(inputBlob) {
    if (!(inputBlob instanceof Blob)) throw new TypeError('图片数据无效');
    const libs = window.FamilyMenuLibs;
    if (!libs || typeof libs.squish !== 'function') {
      throw new Error('图片压缩组件未加载');
    }

    const options = {
      maxWidth: MAX_IMAGE_EDGE,
      maxHeight: MAX_IMAGE_EDGE,
      quality: IMAGE_QUALITY,
    };

    const webpResult = await libs.squish(inputBlob, { ...options, format: 'image/webp' });
    let blob = webpResult && webpResult.blob;
    if (!(blob instanceof Blob) || blob.size === 0) {
      throw new Error('图片压缩失败');
    }

    if (blob.type !== 'image/webp') {
      const jpegResult = await libs.squish(inputBlob, { ...options, format: 'image/jpeg' });
      if (jpegResult && jpegResult.blob instanceof Blob && jpegResult.blob.size > 0) {
        blob = jpegResult.blob;
      }
    }

    return blob;
  }

  function getImageMimeType(blob) {
    return blob && typeof blob.type === 'string' && blob.type.startsWith('image/')
      ? blob.type
      : 'image/webp';
  }

  function revokePreviousImageUrls(urls) {
    urls.forEach((url) => {
      if (url) URL.revokeObjectURL(url);
    });
  }

  /**
   * 更新某道菜在内存里的图片：创建新的 object URL，并返回旧 URL。
   * 调用方在重新渲染页面后 revoke 旧 URL，避免正在使用的图片先失效。
   */
  function replaceRecipeImageInMemory(recipeId, blob) {
    const previousUrl = imageUrls.get(recipeId) || '';
    if (blob) {
      imageBlobs.set(recipeId, blob);
      imageUrls.set(recipeId, URL.createObjectURL(blob));
    } else {
      imageBlobs.delete(recipeId);
      imageUrls.delete(recipeId);
    }
    return previousUrl;
  }

  /** 页面加载时：从 IndexedDB 读取所有图片 Blob，并为当前菜谱生成 object URL。 */
  async function loadImagesFromDbIntoMemory() {
    const entries = await idbGetAllImages();
    const validIds = new Set(recipes.map((recipe) => recipe.id));

    for (const entry of entries) {
      if (!validIds.has(entry.id)) continue;
      imageBlobs.set(entry.id, entry.blob);
      const previousUrl = imageUrls.get(entry.id);
      imageUrls.set(entry.id, URL.createObjectURL(entry.blob));
      if (previousUrl) URL.revokeObjectURL(previousUrl);
    }
  }

  /** 压缩失败或保存失败时，把 IndexedDB 里的图片恢复成修改前的内容。 */
  async function restoreRecipeImageAfterFailedSave(recipeId, previousBlob) {
    if (previousBlob) {
      await idbPutImage(recipeId, previousBlob);
    } else {
      await idbDeleteImage(recipeId);
    }
  }

  /* ---------- 表单里的图片预览 ---------- */

  function revokePendingImagePreview() {
    if (pendingImagePreviewUrl) {
      URL.revokeObjectURL(pendingImagePreviewUrl);
      pendingImagePreviewUrl = '';
    }
  }

  /** 设置表单当前图片（Blob），同时生成预览用的 object URL。 */
  function setPendingImage(blob, dirty) {
    revokePendingImagePreview();
    pendingImageBlob = blob || null;
    pendingImageDirty = Boolean(dirty);

    if (pendingImageBlob) {
      pendingImagePreviewUrl = URL.createObjectURL(pendingImageBlob);
      imagePreviewImg.src = pendingImagePreviewUrl;
      imagePreview.hidden = false;
    } else {
      imagePreviewImg.removeAttribute('src');
      imagePreview.hidden = true;
    }
  }

  /** 清空表单里的图片（关闭弹窗 / 新建下一道菜时用）。 */
  function resetImagePicker() {
    imageRequestToken += 1;
    recipeImageInput.value = '';
    setPendingImage(null, false);
    imageStatus.textContent = '';
    imageStatus.hidden = true;
    clearImageError();
    setImageProcessing(false);
  }

  /** 用户点「移除图片」：标记为有改动，编辑保存时才会删除 IndexedDB 里的旧图。 */
  function clearPendingImageSelection() {
    imageRequestToken += 1;
    recipeImageInput.value = '';
    setPendingImage(null, true);
    imageStatus.textContent = '';
    imageStatus.hidden = true;
    clearImageError();
    setImageProcessing(false);
  }

  function getSubmitLabel() {
    return editingRecipeId === null ? '保存菜谱' : '保存修改';
  }

  function updateSubmitButtonState() {
    submitButton.disabled = imageProcessing || formSaving;
    submitButton.textContent = imageProcessing
      ? '图片处理中…'
      : formSaving
        ? '保存中…'
        : getSubmitLabel();
  }

  function setImageProcessing(isProcessing) {
    imageProcessing = isProcessing;
    updateSubmitButtonState();
  }

  function setFormSaving(isSaving) {
    formSaving = isSaving;
    closeRecipeFormButton.disabled = isSaving;
    cancelRecipeFormButton.disabled = isSaving;
    updateSubmitButtonState();
  }

  function clearImageError() {
    imageError.textContent = '';
    imageError.hidden = true;
  }

  function showImageError(message) {
    imageError.textContent = message;
    imageError.hidden = false;
  }

  async function handleImageFileChange() {
    const file = recipeImageInput.files && recipeImageInput.files[0];
    clearImageError();
    if (!file) return;

    if (file.type && !file.type.startsWith('image/')) {
      recipeImageInput.value = '';
      showImageError('请选择图片文件（JPG、PNG、WebP 等）。');
      return;
    }

    if (file.size > MAX_IMAGE_FILE_SIZE) {
      recipeImageInput.value = '';
      showImageError('这张图片太大了，请选择 20MB 以内的图片。');
      return;
    }

    const token = ++imageRequestToken;
    imageStatus.textContent = '正在压缩图片…';
    imageStatus.hidden = false;
    setImageProcessing(true);

    try {
      const compressedBlob = await compressImageBlob(file);
      if (token !== imageRequestToken) return;
      setPendingImage(compressedBlob, true);
    } catch (error) {
      if (token !== imageRequestToken) return;
      console.warn('处理图片失败：', error);
      recipeImageInput.value = '';
      showImageError('无法处理这张图片，请换一张 JPG、PNG 或 WebP 图片再试。');
    } finally {
      if (token === imageRequestToken) {
        imageStatus.textContent = '';
        imageStatus.hidden = true;
        setImageProcessing(false);
      }
    }
  }

  /* ============================================================
   * 五、表单动态行：食材 / 配料 / 步骤
   * ============================================================ */

  function createRemoveButton(label) {
    const button = createElement('button', 'icon-btn remove-row', '×');
    button.type = 'button';
    button.setAttribute('aria-label', label);
    button.title = label;
    return button;
  }

  /** 创建一行「名称 + 用量」，kind 为 ingredient（食材）或 seasoning（配料）。 */
  function createAmountRow(kind, value = {}) {
    const row = createElement('div', `row ${kind}-row`);
    const labelText = kind === 'seasoning' ? '配料' : '食材';

    const nameField = createElement('input', `input ${kind}-name`);
    nameField.type = 'text';
    nameField.placeholder = `${labelText}名称`;
    nameField.autocomplete = 'off';
    nameField.value = typeof value.name === 'string' ? value.name : '';
    nameField.setAttribute('aria-label', `${labelText}名称`);

    const amountField = createElement('input', `input ${kind}-amount`);
    amountField.type = 'text';
    amountField.placeholder = '用量';
    amountField.autocomplete = 'off';
    amountField.value = typeof value.amount === 'string' ? value.amount : '';
    amountField.setAttribute('aria-label', '用量');

    row.append(
      nameField,
      amountField,
      createRemoveButton(kind === 'seasoning' ? '删除这一行配料' : '删除这一行食材')
    );
    return row;
  }

  function createIngredientRow(value) {
    return createAmountRow('ingredient', value);
  }

  function createSeasoningRow(value) {
    return createAmountRow('seasoning', value);
  }

  function createStepRow(step = '') {
    const row = createElement('div', 'row step-row');

    const number = createElement('span', 'step-number', '1');
    number.setAttribute('aria-hidden', 'true');

    const stepField = createElement('textarea', 'input step-input');
    stepField.rows = 2;
    stepField.placeholder = '写下这一步的做法';
    stepField.value = typeof step === 'string' ? step : '';
    stepField.setAttribute('aria-label', '步骤');

    row.append(number, stepField, createRemoveButton('删除这一步'));
    return row;
  }

  /** 每行增删后，更新编号、无障碍标签和「最后一行不可删」的状态。 */
  function syncRowList(list) {
    const rows = Array.from(list.querySelectorAll('.row'));

    rows.forEach((row, index) => {
      const isStep = row.classList.contains('step-row');
      const isSeasoning = row.classList.contains('seasoning-row');
      const removeButton = row.querySelector('.remove-row');
      const isOnlyRow = rows.length === 1;
      const itemLabel = isSeasoning ? '配料' : '食材';
      const label = isStep ? `删除第 ${index + 1} 步` : `删除这一行${itemLabel}`;

      removeButton.disabled = isOnlyRow;
      removeButton.setAttribute('aria-label', label);
      removeButton.title = isOnlyRow ? '至少保留一行' : label;

      if (isStep) {
        row.querySelector('.step-number').textContent = String(index + 1);
        row.querySelector('.step-input').setAttribute('aria-label', `步骤 ${index + 1}`);
      } else {
        const prefix = isSeasoning ? 'seasoning' : 'ingredient';
        row
          .querySelector(`.${prefix}-name`)
          .setAttribute('aria-label', `第 ${index + 1} 行${itemLabel}名称`);
        row
          .querySelector(`.${prefix}-amount`)
          .setAttribute('aria-label', `第 ${index + 1} 行${itemLabel}用量`);
      }
    });
  }

  function removeRow(list, removeButton, focusSelector, fallbackFocusTarget) {
    if (removeButton.disabled) return;

    const row = removeButton.closest('.row');
    if (!row) return;
    if (list.querySelectorAll('.row').length <= 1) return;

    // 删掉一行后，把焦点交给相邻行，避免焦点丢失到页面顶部。
    const neighbor = row.previousElementSibling || row.nextElementSibling;
    row.remove();
    syncRowList(list);

    if (neighbor) {
      neighbor.querySelector(focusSelector)?.focus();
    } else {
      fallbackFocusTarget.focus();
    }
  }

  /* ============================================================
   * 六、表单读取与校验
   * ============================================================ */

  /**
   * 读取「名称 + 用量」行。整行留空会跳过；只填一半会报错。
   * required 为 true 时至少要有完整的一行（食材），为 false 时可以全部留空（配料）。
   */
  function readPairRows(list, prefix, options) {
    const { required, itemLabel, emptyMessage } = options;
    const rows = Array.from(list.querySelectorAll('.row'));
    const items = [];

    for (const row of rows) {
      const nameField = row.querySelector(`.${prefix}-name`);
      const amountField = row.querySelector(`.${prefix}-amount`);
      const name = nameField.value.trim();
      const amount = amountField.value.trim();

      // 整行留空视为「没用到的行」，直接跳过。
      if (!name && !amount) continue;

      if (!name) {
        return { error: `请填写${itemLabel}名称，或删除这一行。`, focus: nameField };
      }
      if (!amount) {
        return { error: `请补充「${name}」的用量，或删除这一行。`, focus: amountField };
      }

      items.push({ name, amount });
    }

    if (required && items.length === 0) {
      return {
        error: emptyMessage,
        focus: list.querySelector(`.${prefix}-name`),
      };
    }

    return { items };
  }

  function readIngredients() {
    return readPairRows(ingredientList, 'ingredient', {
      required: true,
      itemLabel: '食材',
      emptyMessage: '请至少填写一种食材，食材名称和用量都不能为空。',
    });
  }

  function readSeasonings() {
    return readPairRows(seasoningList, 'seasoning', {
      required: false,
      itemLabel: '配料',
      emptyMessage: '',
    });
  }

  function readSteps() {
    const stepFields = Array.from(stepList.querySelectorAll('.step-input'));
    const steps = stepFields.map((field) => field.value.trim()).filter(Boolean);

    if (steps.length === 0) {
      return { error: '请至少填写一个步骤。', focus: stepFields[0] };
    }

    return { steps };
  }

  function showFormError(message, focusTarget) {
    formError.textContent = message;
    formError.hidden = false;
    if (focusTarget) focusTarget.focus();
  }

  function clearFormError() {
    formError.textContent = '';
    formError.hidden = true;
  }

  /* ============================================================
   * 七、添加 / 编辑弹窗
   * ============================================================ */

  /** 用一行空行或多行数据填充列表。 */
  function setRowList(list, values, createRow) {
    const nodes = values.length > 0 ? values.map((value) => createRow(value)) : [createRow()];
    list.replaceChildren(...nodes);
    syncRowList(list);
  }

  /** 打开弹窗前，把表单填成「新建」或某道已有菜谱的内容。 */
  function prepareRecipeForm(recipe = null) {
    editingRecipeId = recipe ? recipe.id : null;

    recipeFormTitle.textContent = recipe ? '编辑菜谱' : '添加菜谱';
    form.reset();
    nameInput.value = recipe ? recipe.name : '';
    tagsInput.value = recipe ? recipe.tags.join(', ') : '';
    tipsInput.value = recipe ? recipe.tips : '';

    setRowList(ingredientList, recipe ? recipe.ingredients : [], createIngredientRow);
    setRowList(seasoningList, recipe ? recipe.seasonings : [], createSeasoningRow);
    setRowList(stepList, recipe ? recipe.steps : [], createStepRow);

    clearFormError();
    resetImagePicker();
    setFormSaving(false);
    if (recipe) {
      const imageBlob = imageBlobs.get(recipe.id);
      if (imageBlob) setPendingImage(imageBlob, false);
    }
  }

  function openRecipeForm(recipe = null) {
    prepareRecipeForm(recipe);

    if (!formDialog.open) {
      formDialog.showModal();
      syncBodyDialogState();
    }

    formDialogScroll.scrollTop = 0;
    nameInput.focus();
  }

  function closeRecipeFormDialog() {
    if (formSaving) return;
    if (formDialog.open) formDialog.close();
  }

  /* ============================================================
   * 八、保存、编辑、删除与记录次数（真正修改数据的地方）
   * ============================================================ */

  async function handleFormSubmit(event) {
    event.preventDefault();
    if (formSaving) return;
    clearFormError();

    if (imageProcessing) {
      showFormError('图片还在处理中，请稍候再保存。');
      return;
    }

    const name = nameInput.value.trim();
    if (!name) {
      showFormError('请先填写菜名。', nameInput);
      return;
    }

    const ingredientResult = readIngredients();
    if (ingredientResult.error) {
      showFormError(ingredientResult.error, ingredientResult.focus);
      return;
    }

    const seasoningResult = readSeasonings();
    if (seasoningResult.error) {
      showFormError(seasoningResult.error, seasoningResult.focus);
      return;
    }

    const stepResult = readSteps();
    if (stepResult.error) {
      showFormError(stepResult.error, stepResult.focus);
      return;
    }

    const isEditing = editingRecipeId !== null;
    const editingId = editingRecipeId;
    const nowIso = new Date().toISOString();
    const recipeFields = {
      name,
      ingredients: ingredientResult.items,
      seasonings: seasoningResult.items,
      steps: stepResult.steps,
      tags: parseTags(tagsInput.value),
      tips: tipsInput.value.trim(),
      updated_at: nowIso,
    };

    let nextRecipes;
    let targetRecipe;

    if (isEditing) {
      const previousRecipe = recipes.find((recipe) => recipe.id === editingId);
      if (!previousRecipe) {
        showFormError('要编辑的菜谱已经不存在了，请关闭弹窗后刷新页面。');
        return;
      }

      // 编辑时保留原来的 id、制作次数、添加时间，以及它在列表中的位置。
      targetRecipe = { ...previousRecipe, ...recipeFields };
      nextRecipes = recipes.map((recipe) =>
        recipe.id === editingId ? targetRecipe : recipe
      );
    } else {
      // 新菜谱放在最前面，列表刷新后也能立刻看到。
      targetRecipe = {
        id: createId(),
        ...recipeFields,
        cookCount: 0,
        createdAt: nowIso,
      };
      nextRecipes = [targetRecipe, ...recipes];
    }

    // 先把图片状态存成局部变量：保存是异步的，期间界面状态可能变化。
    const imageBlobForSave = pendingImageBlob;
    const imageDirtyForSave = pendingImageDirty;
    const existingImageBlob = isEditing ? imageBlobs.get(editingId) || null : null;
    const shouldSaveImage = isEditing ? imageDirtyForSave : Boolean(imageBlobForSave);

    setFormSaving(true);

    try {
      // 图片先写入 IndexedDB。如果随后 localStorage 写入失败，再把图片恢复成旧内容。
      if (shouldSaveImage) {
        if (imageBlobForSave) {
          await idbPutImage(targetRecipe.id, imageBlobForSave);
        } else if (existingImageBlob) {
          await idbDeleteImage(targetRecipe.id);
        }
      }

      // ★ 数据写入位置 1：新增 / 编辑菜谱文字，写回 localStorage（不含图片）。
      if (!saveRecipes(nextRecipes)) {
        if (shouldSaveImage) {
          try {
            await restoreRecipeImageAfterFailedSave(targetRecipe.id, existingImageBlob);
          } catch (restoreError) {
            console.warn('保存失败后恢复旧图片失败：', restoreError);
          }
        }
        showFormError('保存失败：浏览器的本地存储不可用或空间不足，请检查后重试。');
        return;
      }
    } catch (error) {
      console.error('保存菜谱失败：', error);
      if (shouldSaveImage) {
        try {
          await restoreRecipeImageAfterFailedSave(targetRecipe.id, existingImageBlob);
        } catch (restoreError) {
          console.warn('保存失败后恢复旧图片失败：', restoreError);
        }
      }
      showFormError('保存失败：图片或菜谱数据无法写入浏览器存储，请检查存储空间后重试。');
      return;
    } finally {
      setFormSaving(false);
    }

    recipes = nextRecipes;

    let previousImageUrl = '';
    if (shouldSaveImage) {
      previousImageUrl = replaceRecipeImageInMemory(targetRecipe.id, imageBlobForSave);
    }

    // 新建成功后清空搜索，确保刚保存的菜谱立刻出现在列表最上面。
    // 编辑时保留当前搜索条件，方便继续在筛选结果里查看。
    if (!isEditing) {
      searchQuery = '';
      searchInput.value = '';
    }

    closeRecipeFormDialog();
    renderRecipes();
    if (previousImageUrl) URL.revokeObjectURL(previousImageUrl);
    showToast(isEditing ? `已更新「${name}」` : `已保存「${name}」`);
  }

  async function deleteRecipe(recipeId) {
    const targetRecipe = recipes.find((recipe) => recipe.id === recipeId);
    if (!targetRecipe) return;

    const nextRecipes = recipes.filter((recipe) => recipe.id !== recipeId);

    // ★ 数据写入位置 2：删除菜谱文字，写回 localStorage。
    if (!saveRecipes(nextRecipes)) {
      showToast('删除失败：浏览器的本地存储暂时不可用。', 'error');
      return;
    }

    recipes = nextRecipes;
    expandedRecipeIds.delete(recipeId);

    const previousImageUrl = imageUrls.get(recipeId) || '';
    imageBlobs.delete(recipeId);
    imageUrls.delete(recipeId);
    try {
      await idbDeleteImage(recipeId);
    } catch (error) {
      console.warn('删除菜谱图片失败：', error);
    }

    renderRecipes();
    if (previousImageUrl) URL.revokeObjectURL(previousImageUrl);
    showToast(`已删除「${targetRecipe.name}」`);
  }

  function setDetailError(message) {
    const errorElement = detailContent.querySelector('.detail-error');
    if (!errorElement) return;
    errorElement.textContent = message;
    errorElement.hidden = !message;
  }

  function updateDetailCookCount(cookCount) {
    const countElement = detailContent.querySelector('.cook-count');
    if (countElement) countElement.textContent = String(cookCount);
  }

  function incrementCookCount(recipeId) {
    const targetRecipe = recipes.find((recipe) => recipe.id === recipeId);
    if (!targetRecipe) return;

    const updatedRecipe = {
      ...targetRecipe,
      cookCount: targetRecipe.cookCount + 1,
      updated_at: new Date().toISOString(),
    };
    const nextRecipes = recipes.map((recipe) =>
      recipe.id === recipeId ? updatedRecipe : recipe
    );

    // ★ 数据写入位置 3：做了一次，制作次数 +1，写回 localStorage。
    if (!saveRecipes(nextRecipes)) {
      setDetailError('记录失败：浏览器的本地存储暂时不可用，次数没有加上。');
      return;
    }

    recipes = nextRecipes;
    setDetailError('');
    renderRecipes();
    updateDetailCookCount(updatedRecipe.cookCount);
  }

  /* ============================================================
   * 九、搜索与列表渲染
   * ============================================================ */

  function createAmountList(items) {
    const list = createElement('ul', 'ingredient-list');
    items.forEach((item) => {
      const listItem = createElement('li', 'ingredient-item');
      listItem.append(
        createElement('span', '', item.name),
        createElement('span', 'amount', item.amount)
      );
      list.append(listItem);
    });
    return list;
  }

  function createAmountBlock(title, items) {
    const block = createElement('div', 'recipe-block');
    block.append(createElement('h4', '', title), createAmountList(items));
    return block;
  }

  /** 左栏：食材 + （有配料时）配料。 */
  function createRecipeInfoColumn(recipe) {
    const column = createElement('div', 'recipe-info-column');
    column.append(createAmountBlock('食材', recipe.ingredients));
    if (recipe.seasonings.length > 0) {
      column.append(createAmountBlock('配料', recipe.seasonings));
    }
    return column;
  }

  function createStepsBlock(recipe) {
    const block = createElement('div', 'recipe-block');
    block.append(createElement('h4', '', '步骤'));

    const list = createElement('ol', 'step-list');
    recipe.steps.forEach((step) => {
      list.append(createElement('li', '', step));
    });

    block.append(list);
    return block;
  }

  function createTagList(tags, extraClass = '') {
    const tagList = createElement(
      'ul',
      extraClass ? `tag-list ${extraClass}` : 'tag-list'
    );
    tagList.setAttribute('aria-label', '标签');
    tags.forEach((tag) => {
      tagList.append(createElement('li', 'tag', tag));
    });
    return tagList;
  }

  function createTipsBlock(tips, extraClass = '') {
    const block = createElement(
      'section',
      extraClass ? `recipe-tips ${extraClass}` : 'recipe-tips'
    );
    block.append(createElement('h4', '', '做饭心得'), createElement('p', '', tips));
    return block;
  }

  function getRecipeInitial(recipeName) {
    return Array.from(recipeName.trim())[0] || '菜';
  }

  function getRecipePanelId(recipeId) {
    return `recipe-panel-${encodeURIComponent(recipeId)}`;
  }

  function buildThumbnail(recipe, panelId, isExpanded) {
    const button = createElement('button', 'recipe-thumb recipe-toggle');
    button.type = 'button';
    button.dataset.recipeId = recipe.id;
    button.setAttribute('aria-label', `${isExpanded ? '收起' : '展开'}菜谱「${recipe.name}」`);
    button.setAttribute('aria-expanded', String(isExpanded));
    button.setAttribute('aria-controls', panelId);

    const imageUrl = imageUrls.get(recipe.id) || '';
    if (imageUrl) {
      const image = document.createElement('img');
      image.src = imageUrl;
      image.alt = '';
      image.loading = 'lazy';
      image.decoding = 'async';
      button.append(image);
    } else {
      const placeholder = createElement('span', 'thumb-placeholder', getRecipeInitial(recipe.name));
      placeholder.setAttribute('aria-hidden', 'true');
      button.append(placeholder);
    }

    return button;
  }

  /** 只切换当前卡片，不重新渲染列表，这样焦点和页面滚动位置都能保持不动。 */
  function syncCardExpandedState(recipeId, isExpanded) {
    const card = Array.from(recipeList.querySelectorAll('.recipe-card')).find(
      (item) => item.dataset.recipeId === recipeId
    );
    if (!card) return;

    card.classList.toggle('is-expanded', isExpanded);

    const panel = card.querySelector('.recipe-expanded');
    if (panel) panel.hidden = !isExpanded;

    card.querySelectorAll('.recipe-toggle').forEach((button) => {
      button.setAttribute('aria-expanded', String(isExpanded));
    });

    const thumbnail = card.querySelector('.recipe-thumb');
    if (thumbnail) {
      const recipeName = card.querySelector('.recipe-name')?.textContent.trim() || '';
      thumbnail.setAttribute(
        'aria-label',
        `${isExpanded ? '收起' : '展开'}菜谱「${recipeName}」`
      );
    }
  }

  function toggleRecipeExpansion(recipeId) {
    if (!recipes.some((recipe) => recipe.id === recipeId)) return;

    const nextExpanded = !expandedRecipeIds.has(recipeId);
    if (nextExpanded) {
      expandedRecipeIds.add(recipeId);
    } else {
      expandedRecipeIds.delete(recipeId);
    }
    syncCardExpandedState(recipeId, nextExpanded);
  }

  function buildRecipeCard(recipe) {
    const isExpanded = expandedRecipeIds.has(recipe.id);
    const panelId = getRecipePanelId(recipe.id);

    const card = createElement('li', isExpanded ? 'recipe-card is-expanded' : 'recipe-card');
    card.dataset.recipeId = recipe.id;

    const cardTop = createElement('div', 'card-top');

    const cardHead = createElement('div', 'card-head');
    const titleWrap = createElement('div', 'card-title-wrap');

    const nameHeading = createElement('h3', 'recipe-name');
    const titleButton = createElement('button', 'recipe-title-button recipe-toggle', recipe.name);
    titleButton.type = 'button';
    titleButton.dataset.recipeId = recipe.id;
    titleButton.title = '展开或收起菜谱内容';
    titleButton.setAttribute('aria-expanded', String(isExpanded));
    titleButton.setAttribute('aria-controls', panelId);
    const toggleIndicator = createElement('span', 'toggle-indicator');
    toggleIndicator.setAttribute('aria-hidden', 'true');
    titleButton.append(toggleIndicator);
    nameHeading.append(titleButton);
    titleWrap.append(nameHeading);

    const cookMeta = createElement('p', 'cook-meta');
    cookMeta.append(
      document.createTextNode('已做 '),
      createElement('strong', '', String(recipe.cookCount)),
      document.createTextNode(' 次')
    );
    titleWrap.append(cookMeta);

    const cardActions = createElement('div', 'card-actions');

    const editButton = createElement('button', 'btn btn-edit recipe-edit', '编辑');
    editButton.type = 'button';
    editButton.dataset.recipeId = recipe.id;
    editButton.setAttribute('aria-label', `编辑菜谱「${recipe.name}」`);
    editButton.title = '编辑这道菜谱';

    const deleteButton = createElement('button', 'btn btn-delete recipe-delete', '删除');
    deleteButton.type = 'button';
    deleteButton.dataset.recipeId = recipe.id;
    deleteButton.setAttribute('aria-label', `删除菜谱「${recipe.name}」`);

    cardActions.append(editButton, deleteButton);
    cardHead.append(titleWrap, cardActions);

    cardTop.append(buildThumbnail(recipe, panelId, isExpanded), cardHead);

    // 折叠区：默认隐藏，点击卡片 / 标题 / 缩略图后展开
    const expandedPanel = createElement('div', 'recipe-expanded');
    expandedPanel.id = panelId;
    expandedPanel.hidden = !isExpanded;

    if (recipe.tags.length > 0) {
      expandedPanel.append(createTagList(recipe.tags));
    }

    const cardBody = createElement('div', 'recipe-body');
    cardBody.append(createRecipeInfoColumn(recipe), createStepsBlock(recipe));
    expandedPanel.append(cardBody);

    if (recipe.tips) {
      expandedPanel.append(createTipsBlock(recipe.tips));
    }

    // 详情弹窗仍然保留：展开后从这里打开大图、记录次数
    const expandFooter = createElement('div', 'recipe-expand-footer');
    const detailButton = createElement('button', 'btn btn-ghost btn-small recipe-detail-open', '查看详情');
    detailButton.type = 'button';
    detailButton.dataset.recipeId = recipe.id;
    detailButton.title = '打开大图并记录制作次数';
    expandFooter.append(detailButton);
    expandedPanel.append(expandFooter);

    card.append(cardTop, expandedPanel);
    return card;
  }

  function renderRecipes() {
    const count = recipes.length;
    const tokens = getSearchTokens();
    const visibleRecipes = tokens.length > 0
      ? recipes.filter((recipe) => matchesSearch(recipe, tokens))
      : recipes;
    const trimmedQuery = searchQuery.trim();
    const hasQuery = trimmedQuery.length > 0;

    recipeCount.textContent = count === 0 ? '还没有菜谱' : `共 ${count} 道菜`;
    clearSearchButton.hidden = searchQuery.length === 0;

    if (count === 0 || !hasQuery) {
      recipesHint.textContent = '新添加的排在前面';
    } else if (visibleRecipes.length === 0) {
      recipesHint.textContent = '没有匹配的菜谱';
    } else {
      recipesHint.textContent = `找到 ${visibleRecipes.length} 道相关菜谱`;
    }

    if (visibleRecipes.length === 0) {
      emptyState.hidden = false;

      if (count === 0) {
        emptyMark.textContent = '🍲';
        emptyTitle.textContent = '还没有菜谱';
        emptyText.textContent = '点「添加菜谱」，记下第一道菜。';
        emptyAction.textContent = '＋ 添加第一道菜';
        emptyAction.hidden = false;
      } else {
        emptyMark.textContent = '🔎';
        emptyTitle.textContent = `没有找到「${trimmedQuery}」`;
        emptyText.textContent = '试试换一个食材或菜名，或者清空搜索。';
        emptyAction.textContent = '清空搜索';
        emptyAction.hidden = false;
      }
    } else {
      emptyState.hidden = true;
    }

    recipeList.replaceChildren(...visibleRecipes.map(buildRecipeCard));
  }

  function clearSearch(focusSearch = true) {
    searchInput.value = '';
    searchQuery = '';
    renderRecipes();
    if (focusSearch) searchInput.focus();
  }

  function handleEmptyAction() {
    // 没有菜谱时，这个按钮是「添加第一道菜」；有菜谱但搜不到时，是「清空搜索」。
    if (recipes.length === 0) {
      openRecipeForm();
    } else {
      clearSearch();
    }
  }

  /* ============================================================
   * 十、菜谱详情与制作次数
   * ============================================================ */

  function renderRecipeDetail(recipe) {
    const fragment = document.createDocumentFragment();

    const imageUrl = imageUrls.get(recipe.id) || '';
    if (imageUrl) {
      const hero = createElement('div', 'detail-hero');
      const heroImage = document.createElement('img');
      heroImage.src = imageUrl;
      heroImage.alt = `${recipe.name}的成品图`;
      hero.append(heroImage);
      fragment.append(hero);
    }

    const body = createElement('div', 'detail-body');

    const heading = createElement('div', 'detail-heading');
    const nameHeading = createElement('h2', 'detail-name', recipe.name);
    nameHeading.id = 'detail-name';
    heading.append(nameHeading);

    if (recipe.tags.length > 0) {
      heading.append(createTagList(recipe.tags, 'detail-tags'));
    }
    body.append(heading);

    const cookPanel = createElement('section', 'cook-panel');
    cookPanel.setAttribute('aria-label', '制作次数');

    const cookStat = createElement('div', 'cook-stat');
    cookStat.append(createElement('span', 'cook-eyebrow', '已经做过'));

    const cookNumber = createElement('p', 'cook-number');
    cookNumber.setAttribute('aria-live', 'polite');
    cookNumber.append(
      createElement('strong', 'cook-count', String(recipe.cookCount)),
      createElement('span', '', ' 次')
    );
    cookStat.append(cookNumber);

    const incrementButton = createElement('button', 'btn btn-primary cook-increment', '＋ 记一次');
    incrementButton.type = 'button';
    incrementButton.dataset.recipeId = recipe.id;
    incrementButton.title = '做完一次就点一下，次数会保存下来';

    cookPanel.append(cookStat, incrementButton);
    body.append(cookPanel);

    const detailError = createElement('p', 'detail-error');
    detailError.setAttribute('role', 'alert');
    detailError.hidden = true;
    body.append(detailError);

    // 详情弹窗里把做饭心得放在靠前的位置，打开详情就能看到，不用先滚到底。
    if (recipe.tips) {
      body.append(createTipsBlock(recipe.tips, 'detail-tips'));
    }

    const detailGrid = createElement('div', 'detail-grid');
    detailGrid.append(createRecipeInfoColumn(recipe), createStepsBlock(recipe));
    body.append(detailGrid);

    fragment.append(body);
    detailContent.replaceChildren(fragment);
  }

  function openRecipeDetail(recipeId) {
    const recipe = recipes.find((item) => item.id === recipeId);
    if (!recipe) return;

    renderRecipeDetail(recipe);

    if (!detailDialog.open) {
      detailDialog.showModal();
      syncBodyDialogState();
    }

    detailContent.scrollTop = 0;
  }

  function handleRecipeListClick(event) {
    // 编辑按钮：打开预填好的编辑弹窗
    const editButton = event.target.closest('.recipe-edit');
    if (editButton) {
      const recipe = recipes.find((item) => item.id === editButton.dataset.recipeId);
      if (recipe) openRecipeForm(recipe);
      return;
    }

    // 删除按钮：直接删除
    const deleteButton = event.target.closest('.recipe-delete');
    if (deleteButton) {
      deleteRecipe(deleteButton.dataset.recipeId);
      return;
    }

    // 展开区里的「查看详情」按钮：打开原来的详情弹窗（大图 + 记录次数）
    const detailOpenButton = event.target.closest('.recipe-detail-open');
    if (detailOpenButton) {
      openRecipeDetail(detailOpenButton.dataset.recipeId);
      return;
    }

    // 标题和缩略图：展开 / 收起当前菜谱
    const toggleButton = event.target.closest('.recipe-toggle');
    if (toggleButton) {
      toggleRecipeExpansion(toggleButton.dataset.recipeId);
      return;
    }

    // 点击卡片头部空白区域也能展开 / 收起；展开内容里的点击不触发收起，
    // 这样查看步骤或复制文字时不会误把卡片折回去。
    const card = event.target.closest('.recipe-card');
    if (!card) return;
    if (event.target.closest('.recipe-expanded')) return;
    if (event.target.closest('button, a, input, textarea, select, label')) return;
    if (window.getSelection()?.toString().trim()) return;

    toggleRecipeExpansion(card.dataset.recipeId);
  }

  /* ============================================================
   * 十一、局域网同步（当前单向：发起方 → 加入方）
   * ------------------------------------------------------------
   * 使用 lan-link 的「二维码邀请 → 应答」配对，不需要信令服务器。
   * 数据只从发起方发给加入方；加入方合并完会回一条很小的回执用于显示状态，
   * 不会把加入方的菜谱发回发起方。
   * ============================================================ */

  const SYNC_MANIFEST_TYPE = 'family-menu/sync';
  const SYNC_COMPLETE_TYPE = 'family-menu/sync-complete';
  const SYNC_RECEIPT_TYPE = 'family-menu/receipt';
  const SYNC_VERSION = 1;
  const SYNC_IMAGE_TYPE = /^image\/(?:webp|jpeg|png)$/;

  function requireSyncLibs() {
    const libs = window.FamilyMenuLibs;
    if (!libs || typeof libs.createHost !== 'function') {
      throw new Error('同步组件未加载，请刷新页面后重试');
    }
    if (!libs.QRCode || typeof libs.QRCode.toDataURL !== 'function') {
      throw new Error('二维码组件未加载，请刷新页面后重试');
    }
    return libs;
  }

  function friendlySyncError(error) {
    const message = error && error.message ? String(error.message) : String(error || '未知错误');
    return message.length > 240 ? `${message.slice(0, 240)}…` : message;
  }

  function isCurrentSyncSession(session) {
    return session === syncSession && syncDialog.open;
  }

  function syncCount(value) {
    const number = Number(value);
    return Number.isFinite(number) && number > 0 ? Math.floor(number) : 0;
  }

  function setSyncStatus(session, message, tone = 'info') {
    if (!isCurrentSyncSession(session) || !session.statusEl) return;
    session.statusEl.textContent = message;
    session.statusEl.dataset.tone = tone;
    session.statusEl.hidden = !message;
  }

  function syncElement(selector) {
    return syncContent.querySelector(selector);
  }

  function stopSyncScanner(session) {
    if (!session) return;
    if (session.scanner) {
      const scanner = session.scanner;
      session.scanner = null;
      try {
        scanner.stop();
      } catch (error) {
        console.warn('停止扫码失败：', error);
      }
    }
    if (session.scannerUi) {
      const { video, cameraButton } = session.scannerUi;
      if (video) video.hidden = true;
      if (cameraButton) cameraButton.textContent = '打开相机扫码';
      session.scannerUi = null;
    }
  }

  async function toggleSyncCamera(session, ui, codeTextarea, onToken) {
    if (!isCurrentSyncSession(session) || session.busy) return;

    if (session.scanner) {
      stopSyncScanner(session);
      setSyncStatus(session, '已停止扫码。', 'info');
      return;
    }

    const libs = requireSyncLibs();
    if (typeof libs.QrScanner !== 'function') {
      setSyncStatus(session, '当前浏览器不支持相机扫码，请改用粘贴连接码或导入二维码图片。', 'error');
      return;
    }

    const scanner = new libs.QrScanner(ui.video);
    session.scanner = scanner;
    session.scannerUi = ui;
    ui.video.hidden = false;
    ui.cameraButton.textContent = '停止扫码';
    setSyncStatus(session, '正在打开相机…', 'info');

    try {
      const started = await scanner.start(
        (value) => {
          if (!isCurrentSyncSession(session) || session.scanner !== scanner) return;
          stopSyncScanner(session);
          const token = String(value || '').trim();
          if (!token) return;
          codeTextarea.value = token;
          Promise.resolve(onToken(token)).catch((error) => {
            if (isCurrentSyncSession(session)) {
              setSyncStatus(session, friendlySyncError(error), 'error');
            }
          });
        },
        (error) => {
          if (!isCurrentSyncSession(session) || session.scanner !== scanner) return;
          stopSyncScanner(session);
          setSyncStatus(session, friendlySyncError(error), 'error');
        }
      );

      if (!isCurrentSyncSession(session) || session.scanner !== scanner) {
        try { scanner.stop(); } catch {}
        return;
      }
      if (started === false) {
        stopSyncScanner(session);
        setSyncStatus(session, '相机没有成功打开，请重试或改用粘贴连接码。', 'error');
        return;
      }
      setSyncStatus(session, '请将二维码放入取景框内…', 'info');
    } catch (error) {
      if (!isCurrentSyncSession(session)) return;
      stopSyncScanner(session);
      setSyncStatus(session, friendlySyncError(error), 'error');
    }
  }

  async function importSyncQrImage(session, ui, codeTextarea, onToken) {
    if (!isCurrentSyncSession(session) || session.busy) return;
    const file = ui.fileInput.files && ui.fileInput.files[0];
    ui.fileInput.value = '';
    if (!file) return;

    stopSyncScanner(session);
    setSyncStatus(session, '正在识别二维码图片…', 'info');

    try {
      const libs = requireSyncLibs();
      if (typeof libs.decodeQrImage !== 'function') {
        throw new Error('当前浏览器不支持二维码图片识别，请粘贴连接码。');
      }
      const value = String(await libs.decodeQrImage(file)).trim();
      if (!isCurrentSyncSession(session)) return;
      if (!value) throw new Error('没有识别到二维码内容。');
      codeTextarea.value = value;
      await onToken(value);
    } catch (error) {
      if (isCurrentSyncSession(session)) {
        setSyncStatus(session, friendlySyncError(error), 'error');
      }
    }
  }

  async function renderSyncQr(session, image, loading, token) {
    const libs = requireSyncLibs();
    const dataUrl = await libs.QRCode.toDataURL(token, {
      errorCorrectionLevel: 'L',
      margin: 2,
      width: 720,
      color: { dark: '#2d2a22', light: '#fffdf8' },
    });
    if (!isCurrentSyncSession(session)) return;
    image.src = dataUrl;
    image.hidden = false;
    if (loading) loading.hidden = true;
  }

  async function copySyncCode(button, textarea) {
    const value = textarea.value.trim();
    if (!value) return;

    let copied = false;
    try {
      await navigator.clipboard.writeText(value);
      copied = true;
    } catch {
      textarea.focus();
      textarea.select();
      try {
        copied = document.execCommand('copy');
      } catch {
        copied = false;
      }
    }

    const originalLabel = button.dataset.label || button.textContent;
    button.dataset.label = originalLabel;
    button.textContent = copied ? '已复制' : '请手动复制';
    window.setTimeout(() => {
      if (button.isConnected) button.textContent = originalLabel;
    }, 1600);
  }

  /* ---------- 同步弹窗的界面构建 ---------- */

  function createSyncStatusElement() {
    const status = createElement('p', 'sync-status');
    status.id = 'sync-status';
    status.setAttribute('role', 'status');
    status.setAttribute('aria-live', 'polite');
    status.hidden = true;
    return status;
  }

  function createSyncTitle(titleText, subtitleText) {
    const head = createElement('div', 'sync-heading');
    const title = createElement('h2', 'sync-title', titleText);
    title.id = 'sync-title';
    head.append(title, createElement('p', 'sync-subtitle', subtitleText));
    return head;
  }

  function createSyncStepTitle(stepNumber, titleText) {
    const heading = createElement('h3', 'sync-step-title');
    const number = createElement('span', 'sync-step-number', String(stepNumber));
    number.setAttribute('aria-hidden', 'true');
    heading.append(number, createElement('span', '', titleText));
    return heading;
  }

  function createSyncCodeField({ id, labelText, readOnly = false, placeholder = '', disabled = false }) {
    const field = createElement('div', 'sync-field');
    const label = createElement('label', 'sync-code-label', labelText);
    label.htmlFor = id;
    const textarea = createElement('textarea', 'sync-code');
    textarea.id = id;
    textarea.rows = 3;
    textarea.spellcheck = false;
    textarea.autocomplete = 'off';
    textarea.setAttribute('autocapitalize', 'off');
    textarea.placeholder = placeholder;
    textarea.readOnly = readOnly;
    textarea.disabled = disabled;
    textarea.addEventListener('focus', () => {
      if (textarea.readOnly && textarea.value) textarea.select();
    });
    field.append(label, textarea);
    return { field, textarea };
  }

  function createSyncQrBlock(id, alt, loadingText) {
    const wrap = createElement('div', 'sync-qr');
    const loading = createElement('p', 'sync-qr-loading', loadingText);
    const image = createElement('img', 'sync-qr-image');
    image.id = id;
    image.alt = alt;
    image.hidden = true;
    wrap.append(loading, image);
    return { wrap, loading, image };
  }

  function createCopyCodeButton(id, textarea) {
    const button = createElement('button', 'btn btn-ghost btn-small', '复制');
    button.id = id;
    button.type = 'button';
    button.disabled = true;
    button.addEventListener('click', () => {
      void copySyncCode(button, textarea);
    });
    return button;
  }

  function createSyncScanControls(session, prefix, codeTextarea, disabled, onToken) {
    const wrapper = createElement('div', 'sync-scan');
    const actions = createElement('div', 'sync-scan-actions');
    const cameraButton = createElement('button', 'btn btn-ghost btn-small', '打开相机扫码');
    cameraButton.id = `sync-${prefix}-camera`;
    cameraButton.type = 'button';
    const fileButton = createElement('button', 'btn btn-ghost btn-small', '导入二维码图片');
    fileButton.id = `sync-${prefix}-qr-file-button`;
    fileButton.type = 'button';
    const fileInput = createElement('input');
    fileInput.id = `sync-${prefix}-qr-file`;
    fileInput.type = 'file';
    fileInput.accept = 'image/*';
    fileInput.hidden = true;
    const video = createElement('video', 'sync-video');
    video.id = `sync-${prefix}-video`;
    video.playsInline = true;
    video.muted = true;
    video.hidden = true;
    video.setAttribute('playsinline', '');

    cameraButton.disabled = disabled;
    fileButton.disabled = disabled;
    fileInput.disabled = disabled;

    const ui = { cameraButton, fileButton, fileInput, video };
    actions.append(cameraButton, fileButton);
    wrapper.append(actions, fileInput, video);

    cameraButton.addEventListener('click', () => {
      if (cameraButton.disabled) return;
      void toggleSyncCamera(session, ui, codeTextarea, onToken);
    });
    fileButton.addEventListener('click', () => {
      if (fileButton.disabled) return;
      fileInput.click();
    });
    fileInput.addEventListener('change', () => {
      if (fileInput.disabled) return;
      void importSyncQrImage(session, ui, codeTextarea, onToken);
    });

    return wrapper;
  }

  function createSyncFooter() {
    const footer = createElement('div', 'sync-footer');
    const note = createElement(
      'p',
      'sync-footer-note',
      '目前为单向同步：发起方 → 加入方。文字和图片会一起发送；加入方已有的更新时间更晚的菜谱不会被覆盖，也不会因为对方没有图片而删除本地图片。'
    );
    const actions = createElement('div', 'sync-footer-actions');
    const restart = createElement('button', 'btn btn-ghost btn-small', '重新开始');
    restart.id = 'sync-restart';
    restart.type = 'button';
    restart.addEventListener('click', () => {
      if (currentSyncMode) openSyncDialog(currentSyncMode);
    });
    const close = createElement('button', 'btn btn-ghost btn-small', '关闭');
    close.id = 'sync-footer-close';
    close.type = 'button';
    close.addEventListener('click', () => syncDialog.close());
    actions.append(restart, close);
    footer.append(note, actions);
    return footer;
  }

  function buildHostSyncUI(session) {
    syncContent.replaceChildren();

    const head = createSyncTitle(
      '发起同步',
      '这台设备是发送方。两步配对完成后，会把本机菜谱文字和图片发送给加入方。'
    );
    const status = createSyncStatusElement();
    session.statusEl = status;

    const setup = createElement('div', 'sync-setup');
    session.setupEl = setup;

    const inviteStep = createElement('section', 'sync-step');
    inviteStep.dataset.syncStep = 'host-invite';
    const inviteQr = createSyncQrBlock('sync-invite-qr', '邀请连接二维码', '正在生成邀请二维码…');
    session.inviteQrImage = inviteQr.image;
    session.inviteQrLoading = inviteQr.loading;
    const inviteCode = createSyncCodeField({
      id: 'sync-invite-code',
      labelText: '邀请连接码',
      readOnly: true,
      placeholder: '正在生成连接码…',
    });
    const inviteCopy = createCopyCodeButton('sync-copy-invite', inviteCode.textarea);
    const inviteActions = createElement('div', 'sync-code-actions');
    inviteActions.append(inviteCopy);
    inviteStep.append(
      createSyncStepTitle(1, '让手机扫描邀请二维码'),
      createElement(
        'p',
        'hint sync-hint',
        '在手机上打开本页，点击「加入同步」，扫描这个二维码；也可以输入下面的邀请连接码。'
      ),
      inviteQr.wrap,
      inviteCode.field,
      inviteActions
    );

    const answerStep = createElement('section', 'sync-step');
    answerStep.dataset.syncStep = 'host-answer';
    const answerCode = createSyncCodeField({
      id: 'sync-answer-input',
      labelText: '应答连接码',
      placeholder: '粘贴手机上的应答连接码',
      disabled: true,
    });
    const answerScan = createSyncScanControls(
      session,
      'host',
      answerCode.textarea,
      true,
      (token) => acceptHostAnswer(session, token)
    );
    const acceptButton = createElement('button', 'btn btn-primary sync-primary', '接受应答并连接');
    acceptButton.id = 'sync-accept-answer';
    acceptButton.type = 'button';
    acceptButton.disabled = true;
    acceptButton.addEventListener('click', () => {
      void acceptHostAnswer(session);
    });
    answerStep.append(
      createSyncStepTitle(2, '扫描手机上的应答二维码'),
      createElement(
        'p',
        'hint sync-hint',
        '手机输入邀请码后会显示应答二维码。用相机扫描，或把应答连接码粘贴到这里。'
      ),
      answerCode.field,
      answerScan,
      acceptButton
    );

    setup.append(inviteStep, answerStep);
    syncContent.append(head, status, setup, createSyncFooter());
  }

  function buildGuestSyncUI(session) {
    syncContent.replaceChildren();

    const head = createSyncTitle(
      '加入同步',
      '这台设备是接收方。扫描或输入邀请连接码后，会生成应答二维码给发起方扫描。'
    );
    const status = createSyncStatusElement();
    session.statusEl = status;

    const setup = createElement('div', 'sync-setup');
    session.setupEl = setup;

    const joinStep = createElement('section', 'sync-step');
    joinStep.dataset.syncStep = 'guest-join';
    const offerCode = createSyncCodeField({
      id: 'sync-offer-input',
      labelText: '邀请连接码',
      placeholder: '扫描发起方二维码，或粘贴邀请连接码',
    });
    const offerScan = createSyncScanControls(
      session,
      'guest',
      offerCode.textarea,
      false,
      (token) => joinGuestRoom(session, token)
    );
    const joinButton = createElement('button', 'btn btn-primary sync-primary', '生成应答码');
    joinButton.id = 'sync-join-submit';
    joinButton.type = 'button';
    joinButton.addEventListener('click', () => {
      void joinGuestRoom(session);
    });
    joinStep.append(
      createSyncStepTitle(1, '扫描或输入发起方的邀请连接码'),
      createElement(
        'p',
        'hint sync-hint',
        '请扫描发起方设备上的邀请二维码，或把对方的邀请连接码粘贴到这里。'
      ),
      offerCode.field,
      offerScan,
      joinButton
    );

    const answerStep = createElement('section', 'sync-step');
    answerStep.dataset.syncStep = 'guest-answer';
    answerStep.hidden = true;
    const answerQr = createSyncQrBlock('sync-answer-qr', '应答连接二维码', '正在生成应答二维码…');
    session.answerQrImage = answerQr.image;
    session.answerQrLoading = answerQr.loading;
    const answerCode = createSyncCodeField({
      id: 'sync-answer-code',
      labelText: '应答连接码',
      readOnly: true,
      placeholder: '生成后显示…',
    });
    const copyAnswer = createCopyCodeButton('sync-copy-answer', answerCode.textarea);
    const answerActions = createElement('div', 'sync-code-actions');
    answerActions.append(copyAnswer);
    answerStep.append(
      createSyncStepTitle(2, '让发起方扫描这个应答二维码'),
      createElement(
        'p',
        'hint sync-hint',
        '请让发起方在「发起同步」里扫描这个二维码，或粘贴下方的应答连接码。连接成功后会自动接收并合并菜谱。'
      ),
      answerQr.wrap,
      answerCode.field,
      answerActions
    );

    setup.append(joinStep, answerStep);
    syncContent.append(head, status, setup, createSyncFooter());
  }

  function cleanupSyncSession() {
    const session = syncSession;
    if (!session) return;
    syncSession = null;

    stopSyncScanner(session);
    if (session.room) {
      const room = session.room;
      session.room = null;
      try {
        room.close();
      } catch (error) {
        console.warn('关闭同步连接失败：', error);
      }
    }
  }

  function openSyncDialog(mode) {
    const nextMode = mode === 'host' ? 'host' : 'guest';
    cleanupSyncSession();
    currentSyncMode = nextMode;

    const session = {
      mode: nextMode,
      room: null,
      scanner: null,
      scannerUi: null,
      statusEl: null,
      setupEl: null,
      invitation: null,
      answerAccepted: false,
      transferStarted: false,
      completed: false,
      connected: false,
      busy: false,
      syncId: null,
      incoming: null,
      inviteQrImage: null,
      inviteQrLoading: null,
      answerQrImage: null,
      answerQrLoading: null,
    };
    syncSession = session;

    if (nextMode === 'host') {
      buildHostSyncUI(session);
    } else {
      buildGuestSyncUI(session);
    }

    if (!syncDialog.open) {
      syncDialog.showModal();
      syncBodyDialogState();
    }
    syncContent.scrollTop = 0;

    if (nextMode === 'host') {
      startHostRoom(session);
    } else {
      setSyncStatus(session, '请扫描或粘贴发起方的邀请连接码。', 'info');
    }
  }

  /* ---------- 发起方（发送） ---------- */

  function startHostRoom(session) {
    if (!isCurrentSyncSession(session)) return;

    let libs;
    try {
      libs = requireSyncLibs();
    } catch (error) {
      setSyncStatus(session, friendlySyncError(error), 'error');
      return;
    }

    let room;
    try {
      room = libs.createHost({ maxPeers: 2 });
    } catch (error) {
      setSyncStatus(session, `无法发起同步：${friendlySyncError(error)}`, 'error');
      return;
    }

    session.room = room;
    room.on('state', (state) => handleHostRoomState(session, state));
    room.on('peers', (peers) => {
      if (!isCurrentSyncSession(session)) return;
      if (peers.length > 0) maybeStartHostTransfer(session);
    });
    room.on('error', (error) => {
      if (!isCurrentSyncSession(session) || session.completed) return;
      setSyncStatus(session, `同步出错：${friendlySyncError(error)}`, 'error');
    });
    room.on('message', ({ data }) => {
      if (!isCurrentSyncSession(session)) return;
      handleHostSyncMessage(session, data);
    });

    void createHostInvitation(session, room);
  }

  async function createHostInvitation(session, room) {
    setSyncStatus(session, '正在生成邀请连接码…', 'info');

    try {
      const invitation = await room.createInvitation();
      if (!isCurrentSyncSession(session)) return;
      session.invitation = invitation;

      const codeField = syncElement('#sync-invite-code');
      if (codeField) codeField.value = invitation;
      const copyButton = syncElement('#sync-copy-invite');
      if (copyButton) copyButton.disabled = false;

      let qrReady = false;
      let qrErrorText = '';
      try {
        await renderSyncQr(session, session.inviteQrImage, session.inviteQrLoading, invitation);
        qrReady = true;
      } catch (error) {
        qrErrorText = '二维码生成失败，请让对方手动输入邀请连接码。';
      }

      if (!isCurrentSyncSession(session)) return;
      if (!qrReady && session.inviteQrLoading) {
        session.inviteQrLoading.textContent = '二维码生成失败，请使用下面的连接码';
      }

      // 二维码生成成功或失败后都允许继续：失败时仍可手动复制连接码完成配对。
      setHostAnswerControlsDisabled(session, false);
      if (!session.answerAccepted) {
        setSyncStatus(
          session,
          qrReady
            ? '邀请已生成。请让手机扫描二维码，等手机生成应答码后再扫描应答。'
            : qrErrorText,
          qrReady ? 'info' : 'error'
        );
      }
    } catch (error) {
      if (!isCurrentSyncSession(session)) return;
      setSyncStatus(session, `生成邀请失败：${friendlySyncError(error)}`, 'error');
    }
  }

  function setHostAnswerControlsDisabled(session, disabled) {
    const ids = [
      'sync-answer-input',
      'sync-accept-answer',
      'sync-host-camera',
      'sync-host-qr-file-button',
      'sync-host-qr-file',
    ];
    ids.forEach((id) => {
      const element = syncElement(`#${id}`);
      if (element) element.disabled = disabled;
    });
  }

  async function acceptHostAnswer(session, scannedToken = '') {
    if (!isCurrentSyncSession(session) || session.busy || session.answerAccepted) return;
    if (!session.invitation || !session.room) {
      setSyncStatus(session, '邀请还没有准备好，请稍候再试。', 'error');
      return;
    }

    const input = syncElement('#sync-answer-input');
    const token = String(scannedToken || (input ? input.value : '')).trim();
    if (!token) {
      setSyncStatus(session, '请先扫描或粘贴手机上的应答连接码。', 'error');
      return;
    }
    if (input) input.value = token;

    stopSyncScanner(session);
    session.busy = true;
    const acceptButton = syncElement('#sync-accept-answer');
    if (acceptButton) {
      acceptButton.disabled = true;
      acceptButton.textContent = '正在连接…';
    }
    setSyncStatus(session, '正在校验应答并建立连接…', 'info');

    try {
      await session.room.acceptAnswer(token);
      if (!isCurrentSyncSession(session)) return;
      session.answerAccepted = true;
      if (session.setupEl) session.setupEl.hidden = true;
      setSyncStatus(session, '应答已接受，正在等待手机建立连接…', 'info');
      maybeStartHostTransfer(session);
    } catch (error) {
      if (!isCurrentSyncSession(session)) return;
      if (acceptButton) {
        acceptButton.disabled = false;
        acceptButton.textContent = '接受应答并连接';
      }
      setSyncStatus(session, `无法接受应答：${friendlySyncError(error)}`, 'error');
    } finally {
      if (isCurrentSyncSession(session)) session.busy = false;
    }
  }

  function handleHostRoomState(session, state) {
    if (!isCurrentSyncSession(session)) return;
    if (state === 'connected') {
      maybeStartHostTransfer(session);
    } else if (state === 'closed' && !session.completed) {
      setSyncStatus(session, '同步连接已关闭。', 'error');
    }
  }

  function maybeStartHostTransfer(session) {
    if (!isCurrentSyncSession(session) || session.transferStarted) return;
    const room = session.room;
    if (!room || room.state !== 'connected' || room.peers.length === 0) return;
    session.transferStarted = true;
    void sendAllRecipesToGuest(session);
  }

  /**
   * 发送内容：
   *   1. 文字菜谱（从 localStorage 读取，结构就是 localStorage 里的菜谱数组）
   *   2. 每张图片一个 Blob（从 IndexedDB 读取，key 为菜谱 id）
   *   3. 结束标记
   * 图片全程以二进制 Blob 经 DataChannel 发送，不转 Base64，也不写入 localStorage。
   */
  async function sendAllRecipesToGuest(session) {
    const room = session.room;
    if (!room) return;

    try {
      setSyncStatus(session, '已连接，正在读取本机菜谱…', 'info');

      const rawRecipes = loadRecipes();
      const seenIds = new Set();
      const textRecipes = [];
      for (const raw of rawRecipes) {
        if (!raw || typeof raw !== 'object') continue;
        const recipe = normalizeRecipe(raw);
        if (!recipe.name || seenIds.has(recipe.id)) continue;
        seenIds.add(recipe.id);
        textRecipes.push(recipe);
      }

      const imagePayloads = [];
      for (const recipe of textRecipes) {
        let blob = null;
        try {
          blob = await idbGetImage(recipe.id);
        } catch (error) {
          console.warn('读取同步图片失败：', error);
        }
        if (blob instanceof Blob) {
          imagePayloads.push({ id: recipe.id, blob });
        }
      }

      if (!isCurrentSyncSession(session)) return;

      const syncId = createId();
      session.syncId = syncId;
      const manifest = {
        type: SYNC_MANIFEST_TYPE,
        version: SYNC_VERSION,
        sync_id: syncId,
        generated_at: new Date().toISOString(),
        recipes: textRecipes,
        images: imagePayloads.map(({ id, blob }) => ({
          id,
          type: getImageMimeType(blob),
          size: blob.size,
        })),
      };

      setSyncStatus(session, `正在发送菜谱文字（${textRecipes.length} 条）…`, 'info');
      await room.broadcast(JSON.stringify(manifest));

      for (let index = 0; index < imagePayloads.length; index += 1) {
        if (!isCurrentSyncSession(session)) return;
        setSyncStatus(session, `正在发送图片 ${index + 1}/${imagePayloads.length}…`, 'info');
        await room.broadcast(imagePayloads[index].blob);
      }

      if (!isCurrentSyncSession(session)) return;
      await room.broadcast(
        JSON.stringify({
          type: SYNC_COMPLETE_TYPE,
          version: SYNC_VERSION,
          sync_id: syncId,
          recipe_count: textRecipes.length,
          image_count: imagePayloads.length,
        })
      );

      if (!isCurrentSyncSession(session)) return;
      setSyncStatus(
        session,
        `已发送 ${textRecipes.length} 条菜谱、${imagePayloads.length} 张图片，等待手机确认…`,
        'info'
      );
    } catch (error) {
      if (!isCurrentSyncSession(session)) return;
      console.warn('发送同步数据失败：', error);
      setSyncStatus(session, `发送失败：${friendlySyncError(error)}`, 'error');
    }
  }

  function handleHostSyncMessage(session, data) {
    if (typeof data !== 'string') return;
    let message;
    try {
      message = JSON.parse(data);
    } catch {
      return;
    }
    if (
      !message ||
      message.type !== SYNC_RECEIPT_TYPE ||
      message.version !== SYNC_VERSION ||
      message.sync_id !== session.syncId
    ) {
      return;
    }

    session.completed = true;
    if (!message.ok) {
      setSyncStatus(
        session,
        `手机合并失败：${typeof message.error === 'string' ? message.error : '未知错误'}`,
        'error'
      );
      return;
    }

    const added = syncCount(message.added);
    const updated = syncCount(message.updated);
    const unchanged = syncCount(message.unchanged);
    const imagesStored = syncCount(message.images_stored);
    const imagesFailed = syncCount(message.images_failed);
    const parts = [`新增 ${added} 条`, `更新 ${updated} 条`];
    if (unchanged) parts.push(`保留本地 ${unchanged} 条`);
    if (imagesStored) parts.push(`保存图片 ${imagesStored} 张`);
    if (imagesFailed) parts.push(`${imagesFailed} 张图片保存失败`);
    setSyncStatus(
      session,
      `同步完成：手机已确认接收（${parts.join('，')}）。`,
      imagesFailed ? 'warning' : 'success'
    );
  }

  /* ---------- 加入方（接收并合并） ---------- */

  async function joinGuestRoom(session, scannedToken = '') {
    if (!isCurrentSyncSession(session) || session.busy || session.room) return;

    const input = syncElement('#sync-offer-input');
    const token = String(scannedToken || (input ? input.value : '')).trim();
    if (!token) {
      setSyncStatus(session, '请先扫描或粘贴发起方的邀请连接码。', 'error');
      return;
    }
    if (input) input.value = token;

    stopSyncScanner(session);
    session.busy = true;
    const joinButton = syncElement('#sync-join-submit');
    if (joinButton) {
      joinButton.disabled = true;
      joinButton.textContent = '正在生成应答…';
    }
    setSyncStatus(session, '正在校验邀请码并生成应答…', 'info');

    try {
      const libs = requireSyncLibs();
      const { room, answer } = await libs.joinRoom(token);
      if (!isCurrentSyncSession(session)) {
        try { room.close(); } catch {}
        return;
      }

      session.room = room;
      attachGuestRoomHandlers(session, room);

      const joinStep = syncElement('[data-sync-step="guest-join"]');
      const answerStep = syncElement('[data-sync-step="guest-answer"]');
      if (joinStep) joinStep.hidden = true;
      if (answerStep) answerStep.hidden = false;
      const answerCode = syncElement('#sync-answer-code');
      if (answerCode) answerCode.value = answer;
      const copyAnswer = syncElement('#sync-copy-answer');
      if (copyAnswer) copyAnswer.disabled = false;

      setSyncStatus(session, '应答码已生成。请让发起方扫描或粘贴它，等待连接…', 'info');

      try {
        await renderSyncQr(session, session.answerQrImage, session.answerQrLoading, answer);
      } catch (error) {
        if (!isCurrentSyncSession(session)) return;
        if (session.answerQrLoading) {
          session.answerQrLoading.textContent = '二维码生成失败，请把下面的应答连接码直接发给发起方';
        }
        setSyncStatus(
          session,
          '应答二维码生成失败，请把应答连接码直接发给发起方。',
          'error'
        );
      }

      if (!isCurrentSyncSession(session)) return;
      if (room.state === 'connected') handleGuestConnected(session);
    } catch (error) {
      if (!isCurrentSyncSession(session)) return;
      if (joinButton) {
        joinButton.disabled = false;
        joinButton.textContent = '生成应答码';
      }
      setSyncStatus(session, `无法加入：${friendlySyncError(error)}`, 'error');
    } finally {
      if (isCurrentSyncSession(session)) session.busy = false;
    }
  }

  function attachGuestRoomHandlers(session, room) {
    room.on('state', (state) => handleGuestRoomState(session, state));
    room.on('message', ({ data }) => {
      if (!isCurrentSyncSession(session)) return;
      void handleGuestIncoming(session, data).catch((error) => {
        failGuestSync(session, error);
      });
    });
    room.on('error', (error) => {
      if (!isCurrentSyncSession(session) || session.completed) return;
      setSyncStatus(session, `同步出错：${friendlySyncError(error)}`, 'error');
    });
  }

  function handleGuestRoomState(session, state) {
    if (!isCurrentSyncSession(session)) return;
    if (state === 'connected') {
      handleGuestConnected(session);
    } else if (state === 'closed' && !session.completed) {
      setSyncStatus(session, '同步连接已关闭，没有收到完整数据。请重新开始。', 'error');
    }
  }

  function handleGuestConnected(session) {
    if (session.connected) return;
    session.connected = true;
    if (session.setupEl) session.setupEl.hidden = true;
    if (!session.incoming && !session.completed) {
      setSyncStatus(session, '已连接，正在等待发起方发送菜谱…', 'info');
    }
  }

  function validateSyncManifest(message) {
    if (
      message.version !== SYNC_VERSION ||
      typeof message.sync_id !== 'string' ||
      !message.sync_id ||
      !Array.isArray(message.recipes) ||
      !Array.isArray(message.images)
    ) {
      throw new Error('同步数据格式不正确');
    }

    const imagesMeta = message.images.map((item) => {
      if (
        !item ||
        typeof item !== 'object' ||
        typeof item.id !== 'string' ||
        !item.id ||
        typeof item.type !== 'string' ||
        !SYNC_IMAGE_TYPE.test(item.type) ||
        !Number.isSafeInteger(item.size) ||
        item.size < 0
      ) {
        throw new Error('同步图片信息不正确');
      }
      return { id: item.id, type: item.type, size: item.size };
    });

    return { syncId: message.sync_id, recipesRaw: message.recipes, imagesMeta };
  }

  async function handleGuestIncoming(session, data) {
    if (!isCurrentSyncSession(session) || session.completed) return;

    if (typeof data === 'string') {
      let message;
      try {
        message = JSON.parse(data);
      } catch {
        return;
      }
      if (!message || typeof message !== 'object') return;

      if (message.type === SYNC_MANIFEST_TYPE) {
        const manifest = validateSyncManifest(message);
        session.syncId = manifest.syncId;
        session.incoming = {
          syncId: manifest.syncId,
          recipesRaw: manifest.recipesRaw,
          imagesMeta: manifest.imagesMeta,
          binaries: [],
          completed: false,
        };
        const suffix = manifest.imagesMeta.length > 0
          ? `和 ${manifest.imagesMeta.length} 张图片`
          : '';
        setSyncStatus(
          session,
          `已连接，正在接收 ${manifest.recipesRaw.length} 条菜谱${suffix}…`,
          'info'
        );
        return;
      }

      if (message.type === SYNC_COMPLETE_TYPE) {
        const incoming = session.incoming;
        if (!incoming) throw new Error('没有收到菜谱清单');
        if (message.version !== SYNC_VERSION || message.sync_id !== incoming.syncId) return;
        if (incoming.completed) return;
        if (incoming.binaries.length !== incoming.imagesMeta.length) {
          throw new Error('图片数据不完整，已取消本次合并');
        }
        if (
          typeof message.recipe_count === 'number' &&
          message.recipe_count !== incoming.recipesRaw.length
        ) {
          throw new Error('菜谱数量与清单不一致');
        }
        if (
          typeof message.image_count === 'number' &&
          message.image_count !== incoming.imagesMeta.length
        ) {
          throw new Error('图片数量与清单不一致');
        }
        incoming.completed = true;
        await finalizeGuestSync(session, incoming);
      }
      return;
    }

    if (data instanceof ArrayBuffer || ArrayBuffer.isView(data)) {
      const incoming = session.incoming;
      if (!incoming || incoming.completed) return;

      const index = incoming.binaries.length;
      const meta = incoming.imagesMeta[index];
      if (!meta) throw new Error('收到的图片数量超过清单');

      const bytes = data instanceof ArrayBuffer
        ? data
        : data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength);
      if (bytes.byteLength !== meta.size) {
        throw new Error('收到的图片大小与清单不一致');
      }

      incoming.binaries.push(bytes);
      setSyncStatus(
        session,
        `正在接收图片 ${index + 1}/${incoming.imagesMeta.length}…`,
        'info'
      );
    }
  }

  async function finalizeGuestSync(session, incoming) {
    session.incoming = null;
    if (session.setupEl) session.setupEl.hidden = true;
    setSyncStatus(session, '接收完成，正在合并到本机…', 'info');

    let result;
    try {
      result = await mergeIncomingSync(incoming);
    } catch (error) {
      if (!isCurrentSyncSession(session)) return;
      session.completed = true;
      setSyncStatus(session, `合并失败：${friendlySyncError(error)}`, 'error');
      await sendGuestReceipt(session, {
        sync_id: incoming.syncId,
        ok: false,
        error: friendlySyncError(error),
      });
      return;
    }

    if (!isCurrentSyncSession(session)) return;
    session.completed = true;

    const parts = [`新增 ${result.added} 条`, `更新 ${result.updated} 条`];
    if (result.unchanged) parts.push(`保留本地 ${result.unchanged} 条`);
    if (result.imagesStored) parts.push(`保存图片 ${result.imagesStored} 张`);
    if (result.imagesFailed) parts.push(`${result.imagesFailed} 张图片保存失败`);
    setSyncStatus(
      session,
      `同步完成：${parts.join('，')}。`,
      result.imagesFailed ? 'warning' : 'success'
    );

    await sendGuestReceipt(session, {
      sync_id: incoming.syncId,
      ok: true,
      added: result.added,
      updated: result.updated,
      unchanged: result.unchanged,
      images_stored: result.imagesStored,
      images_failed: result.imagesFailed,
    });
  }

  async function sendGuestReceipt(session, payload) {
    const room = session.room;
    if (!room) return;
    try {
      await room.send(
        room.hostId,
        JSON.stringify({
          type: SYNC_RECEIPT_TYPE,
          version: SYNC_VERSION,
          ...payload,
        })
      );
    } catch (error) {
      console.warn('发送同步回执失败：', error);
    }
  }

  function failGuestSync(session, error) {
    if (!isCurrentSyncSession(session) || session.completed) return;
    session.completed = true;
    session.incoming = null;
    if (session.setupEl) session.setupEl.hidden = true;
    setSyncStatus(session, `同步失败：${friendlySyncError(error)}`, 'error');

    if (session.room && session.syncId) {
      void sendGuestReceipt(session, {
        sync_id: session.syncId,
        ok: false,
        error: friendlySyncError(error),
      });
    }
  }

  function normalizeSyncedRecipe(raw) {
    if (!raw || typeof raw !== 'object') return null;
    const id = typeof raw.id === 'string' ? raw.id.trim() : '';
    const name = typeof raw.name === 'string' ? raw.name.trim() : '';
    if (!id || !name) return null;
    return normalizeRecipe({ ...raw, id, name });
  }

  /**
   * 合并规则：
   *   - 按 id 去重；
   *   - 同一 id，updated_at 较新的一方文字胜出；时间相同保留本地；
   *   - 对方没有某条菜谱的图片时，只合并文字，本地图片保留；
   *   - 对方更新的版本带图片时才替换本地图片；
   *   - 本地独有的菜谱始终保留。
   */
  async function mergeIncomingSync(incoming) {
    const incomingById = new Map();
    for (const raw of incoming.recipesRaw) {
      const recipe = normalizeSyncedRecipe(raw);
      if (!recipe) continue;
      const existing = incomingById.get(recipe.id);
      if (!existing || recipeTime(recipe) > recipeTime(existing)) {
        incomingById.set(recipe.id, recipe);
      }
    }

    const incomingImages = new Map();
    incoming.imagesMeta.forEach((meta, index) => {
      const bytes = incoming.binaries[index];
      if (bytes && SYNC_IMAGE_TYPE.test(meta.type)) {
        incomingImages.set(meta.id, new Blob([bytes], { type: meta.type }));
      }
    });

    const localById = new Map(recipes.map((recipe) => [recipe.id, recipe]));
    const newRecipes = [];
    const replacements = new Map();
    const imagesToStore = [];
    let added = 0;
    let updated = 0;
    let unchanged = 0;

    for (const incomingRecipe of incomingById.values()) {
      const localRecipe = localById.get(incomingRecipe.id);
      if (!localRecipe) {
        newRecipes.push(incomingRecipe);
        added += 1;
        const image = incomingImages.get(incomingRecipe.id);
        if (image) imagesToStore.push({ id: incomingRecipe.id, blob: image });
      } else if (recipeTime(incomingRecipe) > recipeTime(localRecipe)) {
        replacements.set(incomingRecipe.id, incomingRecipe);
        updated += 1;
        const image = incomingImages.get(incomingRecipe.id);
        if (image) imagesToStore.push({ id: incomingRecipe.id, blob: image });
      } else {
        // 本地更新或时间相同：保留本地文字和图片。
        unchanged += 1;
      }
    }

    const merged = [...newRecipes, ...recipes.map((recipe) => replacements.get(recipe.id) || recipe)];
    const textChanged = added > 0 || updated > 0;

    if (textChanged && !saveRecipes(merged)) {
      throw new Error('浏览器本地存储不可用或空间不足');
    }

    let imagesStored = 0;
    let imagesFailed = 0;
    const oldUrls = [];
    for (const item of imagesToStore) {
      try {
        await idbPutImage(item.id, item.blob);
        imagesStored += 1;
        oldUrls.push(replaceRecipeImageInMemory(item.id, item.blob));
      } catch (error) {
        imagesFailed += 1;
        console.warn('保存同步图片失败：', error);
      }
    }

    if (textChanged) recipes = merged;
    if (textChanged || imagesStored > 0) {
      renderRecipes();
      revokePreviousImageUrls(oldUrls);
    }

    return { added, updated, unchanged, imagesStored, imagesFailed };
  }

  /* ============================================================
   * 十二、提示与事件绑定
   * ============================================================ */

  function showToast(message, variant = 'success') {
    if (toastTimer !== null) window.clearTimeout(toastTimer);

    toast.textContent = message;
    toast.classList.toggle('is-error', variant === 'error');
    toast.classList.add('is-visible');

    toastTimer = window.setTimeout(() => {
      toast.classList.remove('is-visible');
      toastTimer = null;
    }, 2600);
  }

  function bindEvents() {
    // 打开「添加菜谱」弹窗
    openAddRecipeButton.addEventListener('click', () => openRecipeForm());

    // 提交表单：校验 → 保存到 localStorage → 重新渲染
    form.addEventListener('submit', handleFormSubmit);

    // 一开始输入就收起上一次的错误提示
    form.addEventListener('input', clearFormError);

    // 关闭 / 取消添加编辑弹窗，以及点击弹窗外遮罩关闭
    closeRecipeFormButton.addEventListener('click', closeRecipeFormDialog);
    cancelRecipeFormButton.addEventListener('click', closeRecipeFormDialog);
    formDialog.addEventListener('click', (event) => {
      if (event.target === formDialog) closeRecipeFormDialog();
    });
    formDialog.addEventListener('cancel', (event) => {
      if (formSaving) event.preventDefault();
    });
    formDialog.addEventListener('close', () => {
      editingRecipeId = null;
      clearFormError();
      resetImagePicker();
      syncBodyDialogState();
    });

    // 选择成品图 / 移除成品图
    recipeImageInput.addEventListener('change', handleImageFileChange);
    removeImageButton.addEventListener('click', () => {
      clearPendingImageSelection();
      recipeImageInput.focus();
    });

    // 添加食材行
    addIngredientButton.addEventListener('click', () => {
      const row = createIngredientRow();
      ingredientList.append(row);
      syncRowList(ingredientList);
      row.querySelector('.ingredient-name').focus();
    });

    // 添加配料行
    addSeasoningButton.addEventListener('click', () => {
      const row = createSeasoningRow();
      seasoningList.append(row);
      syncRowList(seasoningList);
      row.querySelector('.seasoning-name').focus();
    });

    // 添加步骤行
    addStepButton.addEventListener('click', () => {
      const row = createStepRow();
      stepList.append(row);
      syncRowList(stepList);
      row.querySelector('.step-input').focus();
    });

    // 删除食材行（事件委托，动态添加的行也能响应）
    ingredientList.addEventListener('click', (event) => {
      const button = event.target.closest('.remove-row');
      if (!button) return;
      removeRow(ingredientList, button, '.ingredient-name', addIngredientButton);
    });

    // 删除配料行
    seasoningList.addEventListener('click', (event) => {
      const button = event.target.closest('.remove-row');
      if (!button) return;
      removeRow(seasoningList, button, '.seasoning-name', addSeasoningButton);
    });

    // 删除步骤行（事件委托，动态添加的行也能响应）
    stepList.addEventListener('click', (event) => {
      const button = event.target.closest('.remove-row');
      if (!button) return;
      removeRow(stepList, button, '.step-input', addStepButton);
    });

    // 搜索：输入时立即筛选，支持直接用 Esc 清空
    searchInput.addEventListener('input', () => {
      searchQuery = searchInput.value;
      renderRecipes();
    });
    searchInput.addEventListener('keydown', (event) => {
      if (event.key === 'Escape' && searchInput.value !== '') {
        event.preventDefault();
        clearSearch();
      }
    });
    clearSearchButton.addEventListener('click', () => clearSearch());
    emptyAction.addEventListener('click', handleEmptyAction);

    // 点击菜谱卡片 / 标题 / 缩略图：打开详情；点编辑：编辑；点删除：删除
    recipeList.addEventListener('click', handleRecipeListClick);

    // 详情弹窗：关闭按钮、点击遮罩关闭、按 Esc 关闭（close 事件统一收尾）
    detailCloseButton.addEventListener('click', () => detailDialog.close());
    detailDialog.addEventListener('click', (event) => {
      if (event.target === detailDialog) detailDialog.close();
    });
    detailDialog.addEventListener('close', syncBodyDialogState);

    // 详情里的「＋ 记一次」按钮（事件委托，因为详情内容会按菜谱重新生成）
    detailContent.addEventListener('click', (event) => {
      const button = event.target.closest('.cook-increment');
      if (!button) return;
      incrementCookCount(button.dataset.recipeId);
    });

    // 局域网同步：发起 / 加入 / 关闭 / 点击遮罩关闭
    syncStartButton.addEventListener('click', () => openSyncDialog('host'));
    syncJoinButton.addEventListener('click', () => openSyncDialog('guest'));
    syncCloseButton.addEventListener('click', () => syncDialog.close());
    syncDialog.addEventListener('click', (event) => {
      if (event.target === syncDialog) syncDialog.close();
    });
    syncDialog.addEventListener('close', () => {
      cleanupSyncSession();
      syncContent.replaceChildren();
      currentSyncMode = null;
      syncBodyDialogState();
    });
  }

  /**
   * 启动时整理数据：
   *   1. 给旧菜谱补齐 id、updated_at 等字段；
   *   2. 把旧版本塞在 localStorage 里的 Base64 图片迁移成 Blob，存入 IndexedDB；
   *   3. localStorage 只回写纯文字菜谱；
   *   4. 从 IndexedDB 读出图片 Blob，并生成 object URL 供页面渲染。
   */
  async function initializeRecipeStorage() {
    const rawRecipes = loadRecipes();
    const normalized = [];
    const seenIds = new Set();
    const legacyImages = [];

    for (const raw of rawRecipes) {
      if (!raw || typeof raw !== 'object') continue;
      let recipe = normalizeRecipe(raw);
      if (!recipe.name) continue;

      // 理论上旧数据不会有重复 id；万一有，给后出现的菜谱生成新 id，保证 id 唯一。
      while (seenIds.has(recipe.id)) {
        recipe = { ...recipe, id: createId() };
      }
      seenIds.add(recipe.id);

      if (typeof raw.image === 'string' && LEGACY_IMAGE_PATTERN.test(raw.image)) {
        legacyImages.push({ recipeId: recipe.id, dataUrl: raw.image });
      }
      normalized.push(recipe);
    }

    recipes = normalized;

    // 旧图片迁移：data URL → Blob → 压缩 → IndexedDB。
    for (const legacyImage of legacyImages) {
      try {
        const originalBlob = await dataUrlToBlob(legacyImage.dataUrl);
        let blob = originalBlob;
        try {
          blob = await compressImageBlob(originalBlob);
        } catch (error) {
          console.warn('旧图片压缩失败，按原图迁移：', error);
        }
        await idbPutImage(legacyImage.recipeId, blob);
      } catch (error) {
        console.warn('旧图片迁移到 IndexedDB 失败：', error);
      }
    }

    // 写回规范化后的纯文字菜谱；旧的 image 字段会在这里被移除。
    if (!saveRecipes(recipes)) {
      console.warn('规范化后的菜谱文字写回 localStorage 失败。');
    }

    try {
      await loadImagesFromDbIntoMemory();
    } catch (error) {
      console.warn('从 IndexedDB 读取图片失败：', error);
    }
  }

  async function init() {
    // 表单默认各有一行空行。
    ingredientList.append(createIngredientRow());
    seasoningList.append(createSeasoningRow());
    stepList.append(createStepRow());
    syncRowList(ingredientList);
    syncRowList(seasoningList);
    syncRowList(stepList);

    await initializeRecipeStorage();
    bindEvents();
    renderRecipes();
    document.body.dataset.appReady = 'true';
  }

  init().catch((error) => {
    console.error('初始化菜谱页面失败：', error);
  });
})();
