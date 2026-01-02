// ============================================
// X.com 自动翻译插件 - Content Script
// 使用 Grok 翻译接口，实现视觉停留检测防风控
// ============================================

(function() {
    'use strict';

    // ============================================
    // 配置常量
    // ============================================
    const CONFIG = {
        // 视觉停留时间阈值（毫秒）
        VISIBILITY_DELAY: 2000,
        // 熔断恢复时间（毫秒）
        CIRCUIT_BREAKER_TIMEOUT: 60000,
        // Grok 翻译 API 地址
        API_URL: 'https://api.x.com/2/grok/translation.json',
        // 固定的 Bearer Token
        BEARER_TOKEN: 'Bearer AAAAAAAAAAAAAAAAAAAAANRILgAAAAAAnNwIzUejRCOuH5E6I8xnZz4puTs%3D1Zv7ttfk8LF81IUq16cHjhLTvJu4FA33AGWWjCpTnA',
        // 默认目标语言
        DEFAULT_TARGET_LANG: 'zh'
    };

    // ============================================
    // 全局状态
    // ============================================
    let isCircuitBreakerOpen = false;
    let targetLang = CONFIG.DEFAULT_TARGET_LANG;
    const visibilityTimers = new Map();

    // 从 storage 加载语言设置
    chrome.storage.sync.get(['targetLang'], (result) => {
        if (result.targetLang) {
            targetLang = result.targetLang;
        }
    });

    // 监听设置变化
    chrome.storage.onChanged.addListener((changes) => {
        if (changes.targetLang) {
            targetLang = changes.targetLang.newValue;
        }
    });

    // ============================================
    // 工具函数
    // ============================================

    /**
     * 从 Cookie 中获取指定名称的值
     * @param {string} name - Cookie 名称
     * @returns {string|null} Cookie 值
     */
    function getCookie(name) {
        const value = `; ${document.cookie}`;
        const parts = value.split(`; ${name}=`);
        if (parts.length === 2) {
            return parts.pop().split(';').shift();
        }
        return null;
    }

    /**
     * 从推文元素中提取 Tweet ID
     * @param {HTMLElement} tweetElement - 推文 DOM 元素
     * @returns {string|null} Tweet ID
     */
    function extractTweetId(tweetElement) {
        // 查找推文内的状态链接，格式如: /username/status/123456789
        const statusLink = tweetElement.querySelector('a[href*="/status/"]');
        if (statusLink) {
            const match = statusLink.href.match(/\/status\/(\d+)/);
            if (match) {
                return match[1];
            }
        }
        return null;
    }

    /**
     * 检查推文是否是广告
     * @param {HTMLElement} tweetElement - 推文 DOM 元素
     * @returns {boolean}
     */
    function isAdTweet(tweetElement) {
        // 检查是否有 "Ad" 或 "推广" 标签
        const adIndicators = tweetElement.querySelectorAll('span');
        for (const span of adIndicators) {
            const text = span.textContent?.trim();
            if (text === 'Ad' || text === '推广' || text === 'Promoted') {
                return true;
            }
        }
        // 检查是否有广告相关的 data-testid
        if (tweetElement.querySelector('[data-testid*="promoted"]')) {
            return true;
        }
        return false;
    }

    /**
     * 检测文本的主要语言
     * @param {string} text - 文本内容
     * @returns {string} 语言代码
     */
    function detectLanguage(text) {
        const cleanText = text.replace(/[\s\p{P}\p{S}]/gu, '');
        if (cleanText.length === 0) return 'unknown';

        // 各语言字符统计
        const chinese = (text.match(/[\u4e00-\u9fa5]/g) || []).length;
        const japanese = (text.match(/[\u3040-\u309f\u30a0-\u30ff]/g) || []).length; // 平假名+片假名
        const korean = (text.match(/[\uac00-\ud7af\u1100-\u11ff]/g) || []).length;
        const arabic = (text.match(/[\u0600-\u06ff]/g) || []).length;
        const russian = (text.match(/[\u0400-\u04ff]/g) || []).length;
        const thai = (text.match(/[\u0e00-\u0e7f]/g) || []).length;
        const hindi = (text.match(/[\u0900-\u097f]/g) || []).length;
        const vietnamese = (text.match(/[àáạảãâầấậẩẫăằắặẳẵèéẹẻẽêềếệểễìíịỉĩòóọỏõôồốộổỗơờớợởỡùúụủũưừứựửữỳýỵỷỹđ]/gi) || []).length;
        
        const total = cleanText.length;
        
        // 判断主要语言（占比超过30%）
        if (chinese / total > 0.3) return 'zh';
        if (japanese / total > 0.3 || (japanese > 0 && chinese / total < 0.1)) return 'ja';
        if (korean / total > 0.3) return 'ko';
        if (arabic / total > 0.3) return 'ar';
        if (russian / total > 0.3) return 'ru';
        if (thai / total > 0.3) return 'th';
        if (hindi / total > 0.3) return 'hi';
        if (vietnamese / total > 0.1) return 'vi';
        
        // 默认认为是拉丁语系（英语等）
        return 'en';
    }

    /**
     * 检查推文是否需要翻译
     * @param {HTMLElement} tweetElement - 推文 DOM 元素
     * @returns {boolean}
     */
    function shouldTranslate(tweetElement) {
        // 跳过广告
        if (isAdTweet(tweetElement)) return false;
        
        const tweetText = tweetElement.querySelector('[data-testid="tweetText"]');
        if (!tweetText) return false;
        const text = tweetText.textContent || '';
        if (text.trim().length === 0) return false;
        
        // 检测推文语言
        const detectedLang = detectLanguage(text);
        
        // 如果推文语言与目标语言相同，不翻译
        if (detectedLang === targetLang) return false;
        
        // 特殊处理：中文和日文有重叠，需要更精确判断
        if (targetLang === 'zh' && detectedLang === 'ja') return true;
        if (targetLang === 'ja' && detectedLang === 'zh') return true;
        
        return true;
    }

    // ============================================
    // 熔断器逻辑
    // ============================================

    /**
     * 触发熔断器，暂停请求
     */
    function triggerCircuitBreaker() {
        if (isCircuitBreakerOpen) return;
        
        isCircuitBreakerOpen = true;
        console.warn('[X Auto Translate] 熔断器已触发，暂停请求 1 分钟');
        
        setTimeout(() => {
            isCircuitBreakerOpen = false;
            console.log('[X Auto Translate] 熔断器已恢复，可以继续请求');
        }, CONFIG.CIRCUIT_BREAKER_TIMEOUT);
    }

    // ============================================
    // API 请求
    // ============================================

    /**
     * 调用 Grok 翻译 API（处理流式响应）
     * @param {string} tweetId - 推文 ID
     * @returns {Promise<string|null>} 翻译结果
     */
    async function fetchTranslation(tweetId) {
        if (isCircuitBreakerOpen) {
            console.log('[X Auto Translate] 熔断器开启中，跳过请求');
            return null;
        }

        const csrfToken = getCookie('ct0');
        if (!csrfToken) {
            console.error('[X Auto Translate] 无法获取 CSRF Token (ct0)');
            return null;
        }

        try {
            const response = await fetch(CONFIG.API_URL, {
                method: 'POST',
                credentials: 'include',
                headers: {
                    'authorization': CONFIG.BEARER_TOKEN,
                    'x-csrf-token': csrfToken,
                    'content-type': 'application/json',
                    'x-twitter-active-user': 'yes',
                    'x-twitter-auth-type': 'OAuth2Session'
                },
                body: JSON.stringify({
                    id: tweetId,
                    dst_lang: targetLang,
                    content_type: 'POST'
                })
            });

            // 处理错误状态码
            if (response.status === 403 || response.status === 429) {
                console.warn(`[X Auto Translate] API 返回 ${response.status}，触发熔断`);
                triggerCircuitBreaker();
                return null;
            }

            if (!response.ok) {
                console.error(`[X Auto Translate] API 请求失败: ${response.status}`);
                return null;
            }

            // 处理流式响应：多个 JSON 对象拼接在一起
            const text = await response.text();
            let fullTranslation = '';
            
            // 使用正则匹配所有 JSON 对象
            const jsonPattern = /\{"result":\{"content_type":"[^"]*","text":"([^"]*)"\}\}/g;
            let match;
            while ((match = jsonPattern.exec(text)) !== null) {
                fullTranslation += match[1];
            }

            return fullTranslation || null;

        } catch (error) {
            console.error('[X Auto Translate] 请求异常:', error);
            return null;
        }
    }

    // ============================================
    // UI 渲染
    // ============================================

    /**
     * 在推文下方插入翻译结果
     * @param {HTMLElement} tweetElement - 推文 DOM 元素
     * @param {string} translationText - 翻译文本
     */
    function renderTranslation(tweetElement, translationText) {
        const tweetTextElement = tweetElement.querySelector('[data-testid="tweetText"]');
        if (!tweetTextElement) return;

        // 检查是否已经插入过翻译
        if (tweetElement.querySelector('.grok-translation-box')) return;

        // 创建翻译容器
        const translationBox = document.createElement('div');
        translationBox.className = 'grok-translation-box';
        translationBox.style.cssText = `
            font-family: TwitterChirp, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
            color: inherit;
            background-color: rgba(29, 155, 240, 0.1);
            padding: 10px 12px;
            margin-top: 10px;
            border-radius: 8px;
            font-size: 15px;
            line-height: 1.5;
            border-left: 3px solid rgb(29, 155, 240);
        `;

        // 翻译图标 (SVG)
        const iconWrapper = document.createElement('span');
        iconWrapper.style.cssText = `
            display: inline-flex;
            align-items: center;
            margin-right: 8px;
            vertical-align: middle;
        `;
        iconWrapper.innerHTML = `
            <svg width="16" height="16" viewBox="0 0 24 24" fill="rgb(29, 155, 240)">
                <path d="M12.87 15.07l-2.54-2.51.03-.03A17.52 17.52 0 0014.07 6H17V4h-7V2H8v2H1v2h11.17C11.5 7.92 10.44 9.75 9 11.35 8.07 10.32 7.3 9.19 6.69 8h-2c.73 1.63 1.73 3.17 2.98 4.56l-5.09 5.02L4 19l5-5 3.11 3.11.76-2.04zM18.5 10h-2L12 22h2l1.12-3h4.75L21 22h2l-4.5-12zm-2.62 7l1.62-4.33L19.12 17h-3.24z"/>
            </svg>
        `;

        // 处理翻译文本换行
        const content = document.createElement('span');
        content.style.cssText = 'vertical-align: middle;';
        // 处理 \n 和实际换行符
        const formattedText = translationText
            .replace(/\\n/g, '\n')
            .split('\n')
            .filter(line => line.trim() !== '')
            .join('<br>');
        content.innerHTML = formattedText;

        translationBox.appendChild(iconWrapper);
        translationBox.appendChild(content);

        // 插入到推文文本下方
        tweetTextElement.parentNode.insertBefore(
            translationBox, 
            tweetTextElement.nextSibling
        );
    }

    // ============================================
    // 核心翻译逻辑
    // ============================================

    /**
     * 执行推文翻译
     * @param {HTMLElement} tweetElement - 推文 DOM 元素
     */
    async function translateTweet(tweetElement) {
        const tweetId = extractTweetId(tweetElement);
        if (!tweetId) {
            console.log('[X Auto Translate] 无法提取 Tweet ID');
            return;
        }

        // 标记为正在翻译
        tweetElement.dataset.translating = 'true';

        const translation = await fetchTranslation(tweetId);
        if (translation) {
            renderTranslation(tweetElement, translation);
            tweetElement.dataset.translated = 'true';
        }

        delete tweetElement.dataset.translating;
    }

    // ============================================
    // 视觉停留检测 (IntersectionObserver)
    // ============================================

    const intersectionObserver = new IntersectionObserver((entries) => {
        entries.forEach(entry => {
            const tweet = entry.target;
            const tweetId = extractTweetId(tweet);
            
            if (!tweetId) return;

            if (entry.isIntersecting) {
                // 推文进入视口，启动 2 秒计时器
                if (!visibilityTimers.has(tweetId)) {
                    const timer = setTimeout(() => {
                        // 计时器完成，执行翻译
                        if (!tweet.dataset.translated && !tweet.dataset.translating) {
                            translateTweet(tweet);
                        }
                        visibilityTimers.delete(tweetId);
                    }, CONFIG.VISIBILITY_DELAY);
                    
                    visibilityTimers.set(tweetId, timer);
                }
            } else {
                // 推文离开视口，取消计时器
                if (visibilityTimers.has(tweetId)) {
                    clearTimeout(visibilityTimers.get(tweetId));
                    visibilityTimers.delete(tweetId);
                }
            }
        });
    }, {
        threshold: 0.5 // 至少 50% 可见才触发
    });

    // ============================================
    // DOM 变化监听 (MutationObserver)
    // ============================================

    /**
     * 处理新发现的推文
     * @param {HTMLElement} tweet - 推文 DOM 元素
     */
    function processTweet(tweet) {
        // 跳过已处理的推文
        if (tweet.classList.contains('processed')) return;
        
        // 标记为已处理
        tweet.classList.add('processed');

        // 检查是否需要翻译
        if (!shouldTranslate(tweet)) return;

        // 开始监听可见性
        intersectionObserver.observe(tweet);
    }

    const mutationObserver = new MutationObserver((mutations) => {
        mutations.forEach(mutation => {
            mutation.addedNodes.forEach(node => {
                if (node.nodeType !== Node.ELEMENT_NODE) return;

                // 检查节点本身是否是推文
                if (node.matches && node.matches('article[data-testid="tweet"]')) {
                    processTweet(node);
                }

                // 检查子节点中的推文
                if (node.querySelectorAll) {
                    const tweets = node.querySelectorAll('article[data-testid="tweet"]');
                    tweets.forEach(processTweet);
                }
            });
        });
    });

    // ============================================
    // 初始化
    // ============================================

    function init() {
        console.log('[X Auto Translate] 插件已加载');

        // 开始监听 DOM 变化
        mutationObserver.observe(document.body, {
            childList: true,
            subtree: true
        });

        // 处理页面上已存在的推文
        const existingTweets = document.querySelectorAll('article[data-testid="tweet"]');
        existingTweets.forEach(processTweet);
    }

    // 等待 DOM 加载完成后初始化
    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', init);
    } else {
        init();
    }

})();
