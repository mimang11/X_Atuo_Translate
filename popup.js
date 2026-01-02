// Popup 脚本 - 处理语言设置

document.addEventListener('DOMContentLoaded', () => {
    const targetLangSelect = document.getElementById('targetLang');
    const statusEl = document.getElementById('status');

    // 加载保存的设置
    chrome.storage.sync.get(['targetLang'], (result) => {
        if (result.targetLang) {
            targetLangSelect.value = result.targetLang;
        }
    });

    // 保存设置
    targetLangSelect.addEventListener('change', () => {
        const targetLang = targetLangSelect.value;
        chrome.storage.sync.set({ targetLang }, () => {
            // 显示保存状态
            statusEl.classList.add('show');
            setTimeout(() => statusEl.classList.remove('show'), 1500);
        });
    });
});
