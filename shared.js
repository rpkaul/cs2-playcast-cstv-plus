"use strict";
// Used by both index.html and stats.html

// [name, band colour]; the text on a band is white, so keep the colours dark enough to read
const MAPS = {
    ancient: ['Ancient', '#245a41'], anubis: ['Anubis', '#165e60'], cache: ['Cache', '#565f22'],
    dust2: ['Dust II', '#8f5a24'], inferno: ['Inferno', '#963823'], italy: ['Italy', '#87471f'],
    mirage: ['Mirage', '#8a6718'], nuke: ['Nuke', '#28567a'], office: ['Office', '#4d6072'],
    overpass: ['Overpass', '#48592f'], train: ['Train', '#6b3f2b'], vertigo: ['Vertigo', '#3f6f92']
};

function describeMap(raw) {
    const file = String(raw || '').split('/').pop().replace(/^(de|cs|ar)_/, '');
    if (Object.hasOwn(MAPS, file)) return MAPS[file];
    const name = file.replace(/_/g, ' ').trim();
    return [name ? name[0].toUpperCase() + name.slice(1) : 'CS2 match', '#3b4a57'];
}

// navigator.clipboard only exists on https, and relays are often opened as http://IP:8080
async function copy(text) {
    if (navigator.clipboard && window.isSecureContext) {
        try { await navigator.clipboard.writeText(text); return true; } catch { /* try the older way */ }
    }
    const box = document.createElement('textarea');
    box.value = text;
    box.style.cssText = 'position:fixed;top:0;opacity:0';
    document.body.append(box);
    box.select();
    let ok = false;
    try { ok = document.execCommand('copy'); } catch { /* reported below */ }
    box.remove();
    return ok;
}

function playcastCommand(channel) {
    return 'playcast "' + location.origin + '/' + encodeURIComponent(channel) + '"';
}

function setUpCopyButton(button, getText) {
    const label = button.textContent;
    let timer;
    button.addEventListener('click', async () => {
        const text = getText();
        const ok = await copy(text);
        button.focus();
        button.textContent = ok ? 'Copied' : label;
        if (!ok) prompt('Copy this command:', text);
        clearTimeout(timer);
        timer = setTimeout(() => { button.textContent = label; }, 2500);
    });
}

function setText(el, text) { if (el.textContent !== text) el.textContent = text; }
