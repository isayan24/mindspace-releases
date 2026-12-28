import { ipcRenderer } from 'electron';

// Isolated In-Page Annotation Engine for Embedded WebPages
// Uses Chromium CSS Custom Highlight API (Zero DOM mutation) + Floating Action Pill + Attached Glassmorphic Popover

type AnnotationColor = 'yellow' | 'green' | 'blue' | 'coral';

interface AnnotationRecord {
  id: string;
  url: string;
  exactText: string;
  prefixText?: string | null;
  suffixText?: string | null;
  domSelector?: string | null;
  color: AnnotationColor;
  note?: string | null;
  unanchored?: boolean;
}

const COLOR_MAP: Record<AnnotationColor, { bg: string; text: string; underline: string; hex: string }> = {
  yellow: { bg: '#fef08a', text: '#172554', underline: '#ca8a04', hex: '#facc15' },
  green: { bg: '#bbf7d0', text: '#052e16', underline: '#16a34a', hex: '#4ade80' },
  blue: { bg: '#bae6fd', text: '#082f49', underline: '#0284c7', hex: '#60a5fa' },
  coral: { bg: '#fecdd3', text: '#4c0519', underline: '#e11d48', hex: '#fb7185' },
};

class InPageAnnotationEngine {
  private annotationsMap = new Map<string, { annotation: AnnotationRecord; range: Range }>();
  private activeSelectionRange: Range | null = null;
  private pillContainer: HTMLDivElement | null = null;
  private popoverContainer: HTMLDivElement | null = null;
  private currentColor: AnnotationColor = 'yellow';
  private stylesInjected = false;
  private popoverOpenedAt = 0;

  public init() {
    if (typeof window === 'undefined' || !window.document) return;

    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', () => this.setup());
    } else {
      this.setup();
    }
  }

  private setup() {
    this.injectStyles();
    this.bindEvents();
    this.loadAnnotations();
    this.bindIpc();
  }

  private injectStyles() {
    const target = document.head || document.documentElement;
    if (!target) return;

    let styleEl = document.getElementById('mindspace-annotation-styles') as HTMLStyleElement | null;
    if (!styleEl) {
      styleEl = document.createElement('style');
      styleEl.id = 'mindspace-annotation-styles';
      target.appendChild(styleEl);
    }

    if (this.stylesInjected && styleEl.textContent) return;
    this.stylesInjected = true;

    styleEl.textContent = `
      ::highlight(mindspace-yellow) {
        background-color: ${COLOR_MAP.yellow.bg} !important;
        color: ${COLOR_MAP.yellow.text} !important;
        text-decoration: underline 2px ${COLOR_MAP.yellow.underline} !important;
      }
      ::highlight(mindspace-green) {
        background-color: ${COLOR_MAP.green.bg} !important;
        color: ${COLOR_MAP.green.text} !important;
        text-decoration: underline 2px ${COLOR_MAP.green.underline} !important;
      }
      ::highlight(mindspace-blue) {
        background-color: ${COLOR_MAP.blue.bg} !important;
        color: ${COLOR_MAP.blue.text} !important;
        text-decoration: underline 2px ${COLOR_MAP.blue.underline} !important;
      }
      ::highlight(mindspace-coral) {
        background-color: ${COLOR_MAP.coral.bg} !important;
        color: ${COLOR_MAP.coral.text} !important;
        text-decoration: underline 2px ${COLOR_MAP.coral.underline} !important;
      }
      ::highlight(mindspace-pulse) {
        background-color: #c7d2fe !important;
        color: #1e1b4b !important;
        text-decoration: underline 3px #4f46e5 !important;
      }

      /* Isolated Floating Pill & Popover Styling */
      .mindspace-ui-root {
        all: initial;
        position: fixed;
        z-index: 2147483647;
        font-family: "Geist", system-ui, -apple-system, sans-serif;
        font-size: 13px;
        line-height: 1.4;
        box-sizing: border-box;
      }

      .mindspace-pill {
        display: flex;
        align-items: center;
        gap: 6px;
        background: rgba(18, 18, 18, 0.96);
        backdrop-filter: blur(10px);
        -webkit-backdrop-filter: blur(10px);
        border: 1px solid rgba(255, 255, 255, 0.18);
        border-radius: 0px;
        padding: 4px 10px;
        color: #ededed;
        user-select: none;
      }

      .mindspace-color-dot {
        width: 14px;
        height: 14px;
        border-radius: 50%;
        cursor: pointer;
        border: 1.5px solid transparent;
        transition: transform 0.15s ease, border-color 0.15s ease;
      }
      .mindspace-color-dot:hover {
        transform: scale(1.25);
      }
      .mindspace-color-dot.active {
        border-color: #ededed;
        transform: scale(1.15);
      }

      .mindspace-pill-btn {
        display: inline-flex;
        align-items: center;
        gap: 5px;
        background: transparent;
        border: none;
        color: #a3a3a3;
        font-family: "Geist Mono", ui-monospace, monospace;
        font-size: 11px;
        text-transform: uppercase;
        letter-spacing: 0.06em;
        font-weight: 500;
        padding: 4px 8px;
        border-radius: 0px;
        cursor: pointer;
        transition: background-color 0.15s ease, color 0.15s ease;
      }
      .mindspace-pill-btn:hover {
        background-color: rgba(255, 255, 255, 0.08);
        color: #ededed;
      }
      .mindspace-pill-btn:active {
        background-color: rgba(255, 255, 255, 0.14);
      }

      .mindspace-popover {
        width: 290px;
        background: #121212;
        border: 1px solid rgba(255, 255, 255, 0.18);
        border-radius: 0px;
        padding: 12px;
        color: #ededed;
      }

      .mindspace-quote-preview {
        font-size: 11px;
        color: #a3a3a3;
        border-left: 2px solid #f08a59;
        padding-left: 8px;
        margin-bottom: 8px;
        max-height: 48px;
        overflow: hidden;
        text-overflow: ellipsis;
        display: -webkit-box;
        -webkit-line-clamp: 2;
        -webkit-box-orient: vertical;
        font-style: italic;
      }

      .mindspace-textarea {
        width: 100%;
        height: 68px;
        background: #0e0e0e;
        border: 1px solid rgba(255, 255, 255, 0.14);
        border-radius: 0px;
        padding: 6px 8px;
        color: #ededed;
        font-size: 12px;
        resize: none;
        box-sizing: border-box;
        margin-bottom: 8px;
        font-family: inherit;
      }
      .mindspace-textarea:focus {
        outline: none;
        border-color: #f08a59;
      }
    `;
  }

  private bindEvents() {
    const handleSelectionChange = () => {
      const sel = window.getSelection();
      if (!sel || sel.rangeCount === 0 || sel.isCollapsed) {
        return;
      }
      const text = sel.toString().trim();
      if (text.length > 0) {
        this.activeSelectionRange = sel.getRangeAt(0).cloneRange();
        this.showSelectionPill(this.activeSelectionRange);
      }
    };

    document.addEventListener('mouseup', (e) => {
      const target = e.target as HTMLElement | null;
      if (target?.closest('.mindspace-ui-root')) return;

      setTimeout(handleSelectionChange, 10);
    });

    document.addEventListener('contextmenu', () => {
      const sel = window.getSelection();
      if (sel && sel.rangeCount > 0 && !sel.isCollapsed) {
        this.activeSelectionRange = sel.getRangeAt(0).cloneRange();
      }
    });

    document.addEventListener('keyup', (e) => {
      if (e.key === 'Escape') {
        this.hideSelectionPill();
        this.hidePopover();
      }
    });

    document.addEventListener('mousedown', (e) => {
      const target = e.target as HTMLElement | null;
      if (target?.closest('.mindspace-ui-root')) return;

      // Do NOT dismiss pill or collapse cached selection on right-click (e.button === 2)
      if (e.button !== 2) {
        this.hideSelectionPill();
        // Prevent immediate dismissal from trailing mousedown event when context menu closes
        if (Date.now() - this.popoverOpenedAt > 400) {
          this.hidePopover();
        }
        this.checkClickOnHighlight(e);
      }
    });

    window.addEventListener(
      'scroll',
      () => {
        this.hideSelectionPill();
      },
      { passive: true }
    );
  }

  private bindIpc() {
    ipcRenderer.on('desktop:browser:annotation:jump', (_event, annotationId: string) => {
      this.jumpToAnnotation(annotationId);
    });

    ipcRenderer.on(
      'desktop:browser:annotation:highlight-selection',
      async (_event, options: { color?: string; withNote?: boolean; fallbackText?: string }) => {
        let range: Range | null = null;
        const sel = window.getSelection();
        if (sel && sel.rangeCount > 0 && !sel.isCollapsed) {
          range = sel.getRangeAt(0);
        } else if (this.activeSelectionRange) {
          range = this.activeSelectionRange;
        } else if (options?.fallbackText) {
          range = this.locateTextRange(options.fallbackText);
        }

        if (!range) {
          console.warn('[MindSpace InPage] No text selection available to highlight.');
          return;
        }

        const color = (options?.color as AnnotationColor) || this.currentColor;
        if (options?.withNote) {
          const createdAnn = await this.createAnnotationFromRange(range, color, null, true);
          this.openNotePopoverForRange(range, color, createdAnn || undefined);
        } else {
          await this.createAnnotationFromRange(range, color, null, false);
        }
      }
    );

    ipcRenderer.on('desktop:browser:annotations:rehydrate', () => {
      this.loadAnnotations();
    });
  }

  private async loadAnnotations() {
    try {
      this.injectStyles();
      const currentUrl = window.location.href;
      const cleanUrl = currentUrl.split('#')[0] || currentUrl;

      // Fetch by exact URL
      let annotations: AnnotationRecord[] = await ipcRenderer.invoke(
        'desktop:db:annotations:list-by-url',
        currentUrl
      );

      // If no annotations found and current URL had a hash fragment, retry with clean URL
      if ((!annotations || annotations.length === 0) && cleanUrl !== currentUrl) {
        annotations = await ipcRenderer.invoke('desktop:db:annotations:list-by-url', cleanUrl);
      }

      this.renderHighlights(annotations || []);
    } catch (err) {
      console.warn('[MindSpace InPage] Failed to load annotations for page:', err);
    }
  }

  private renderHighlights(annotations: AnnotationRecord[]) {
    this.injectStyles();

    const yellowRanges = new Set<Range>();
    const greenRanges = new Set<Range>();
    const blueRanges = new Set<Range>();
    const coralRanges = new Set<Range>();

    for (const raw of annotations) {
      const ann: AnnotationRecord = {
        id: raw.id,
        url: raw.url,
        exactText: (raw as any).exactText || (raw as any).exact_text || '',
        prefixText: (raw as any).prefixText ?? (raw as any).prefix_text ?? null,
        suffixText: (raw as any).suffixText ?? (raw as any).suffix_text ?? null,
        domSelector: (raw as any).domSelector ?? (raw as any).dom_selector ?? null,
        color: (raw.color as AnnotationColor) || 'yellow',
        note: raw.note ?? null,
      };

      if (!ann.exactText) continue;

      let range: Range | null = null;
      const existing = this.annotationsMap.get(ann.id);
      if (existing && existing.range.startContainer && existing.range.startContainer.isConnected) {
        range = existing.range;
      } else {
        range = this.locateTextRange(ann.exactText, ann.prefixText, ann.suffixText);
      }

      if (range) {
        this.annotationsMap.set(ann.id, { annotation: ann, range });
        switch (ann.color) {
          case 'green':
            greenRanges.add(range);
            break;
          case 'blue':
            blueRanges.add(range);
            break;
          case 'coral':
            coralRanges.add(range);
            break;
          case 'yellow':
          default:
            yellowRanges.add(range);
            break;
        }
      }
    }

    if (typeof (CSS as any) !== 'undefined' && (CSS as any).highlights) {
      const highlights = (CSS as any).highlights;
      highlights.set('mindspace-yellow', new (window as any).Highlight(...yellowRanges));
      highlights.set('mindspace-green', new (window as any).Highlight(...greenRanges));
      highlights.set('mindspace-blue', new (window as any).Highlight(...blueRanges));
      highlights.set('mindspace-coral', new (window as any).Highlight(...coralRanges));
    }
  }

  private addRangeToHighlights(range: Range, color: AnnotationColor) {
    this.injectStyles();
    if (typeof (CSS as any) !== 'undefined' && (CSS as any).highlights) {
      const highlights = (CSS as any).highlights;
      const highlightName = `mindspace-${color}`;
      let currentHighlight = highlights.get(highlightName);
      if (!currentHighlight) {
        currentHighlight = new (window as any).Highlight(range);
        highlights.set(highlightName, currentHighlight);
      } else {
        currentHighlight.add(range);
      }
    }
  }

  private locateTextRange(exact: string, prefix?: string | null, suffix?: string | null): Range | null {
    if (!exact || !document.body) return null;

    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT, {
      acceptNode: (node) => {
        const parent = node.parentElement;
        if (!parent) return NodeFilter.FILTER_REJECT;
        const tag = parent.tagName.toUpperCase();
        if (['SCRIPT', 'STYLE', 'NOSCRIPT', 'SVG'].includes(tag) || parent.closest('.mindspace-ui-root')) {
          return NodeFilter.FILTER_REJECT;
        }
        return NodeFilter.FILTER_ACCEPT;
      },
    });

    const textNodes: Text[] = [];
    const charOffsets: number[] = [0];
    let fullText = '';

    let currentNode = walker.nextNode();
    while (currentNode) {
      const t = currentNode as Text;
      textNodes.push(t);
      fullText += t.nodeValue || '';
      charOffsets.push(fullText.length);
      currentNode = walker.nextNode();
    }

    let matchIdx = -1;
    let matchLen = exact.length;

    if (prefix && suffix) {
      const targetQuery = `${prefix}${exact}${suffix}`;
      const queryIdx = fullText.indexOf(targetQuery);
      if (queryIdx !== -1) {
        matchIdx = queryIdx + prefix.length;
      }
    }

    if (matchIdx === -1) {
      matchIdx = fullText.indexOf(exact);
    }

    // Whitespace-normalized fallback if exact substring not found
    if (matchIdx === -1) {
      const normExact = exact.replace(/\s+/g, ' ').trim();
      const normFull = fullText.replace(/\s+/g, ' ');
      const normIdx = normFull.indexOf(normExact);
      if (normIdx !== -1) {
        let fIdx = 0;
        let nIdx = 0;
        let inSpace = false;
        while (fIdx < fullText.length && nIdx < normIdx) {
          const char = fullText[fIdx];
          if (char && /\s/.test(char)) {
            if (!inSpace) {
              inSpace = true;
              nIdx++;
            }
          } else {
            inSpace = false;
            nIdx++;
          }
          fIdx++;
        }
        matchIdx = fIdx;
        let endNIdx = normIdx + normExact.length;
        while (fIdx < fullText.length && nIdx < endNIdx) {
          const char = fullText[fIdx];
          if (char && /\s/.test(char)) {
            if (!inSpace) {
              inSpace = true;
              nIdx++;
            }
          } else {
            inSpace = false;
            nIdx++;
          }
          fIdx++;
        }
        matchLen = Math.max(1, fIdx - matchIdx);
      }
    }

    if (matchIdx === -1) {
      return null;
    }

    const matchEndIdx = matchIdx + matchLen;

    let startNode: Text | null = null;
    let startOffset = 0;
    let endNode: Text | null = null;
    let endOffset = 0;

    for (let i = 0; i < textNodes.length; i++) {
      const nodeStart = charOffsets[i] ?? 0;
      const nodeEnd = charOffsets[i + 1] ?? 0;
      const node = textNodes[i];
      if (!node) continue;

      if (!startNode && matchIdx >= nodeStart && matchIdx < nodeEnd) {
        startNode = node;
        startOffset = matchIdx - nodeStart;
      }

      if (!endNode && matchEndIdx > nodeStart && matchEndIdx <= nodeEnd) {
        endNode = node;
        endOffset = matchEndIdx - nodeStart;
        break;
      }
    }

    if (startNode && !endNode && textNodes.length > 0) {
      endNode = textNodes[textNodes.length - 1] || null;
      endOffset = (endNode?.nodeValue || '').length;
    }

    if (startNode && endNode) {
      const range = document.createRange();
      range.setStart(startNode, startOffset);
      range.setEnd(endNode, endOffset);
      return range;
    }

    return null;
  }

  private showSelectionPill(range: Range) {
    if (!this.pillContainer) {
      this.pillContainer = document.createElement('div');
      this.pillContainer.className = 'mindspace-ui-root';
      (document.documentElement || document.body).appendChild(this.pillContainer);
    }

    const rect = range.getBoundingClientRect();
    if (rect.width === 0 && rect.height === 0) return;

    // Viewport-relative coordinates (fixed position) with horizontal clamping
    const pillWidth = 320;
    const pillHeight = 40;
    const rawX = rect.left + rect.width / 2 - pillWidth / 2;
    const pillX = Math.max(10, Math.min(window.innerWidth - pillWidth - 10, rawX));

    // Place above selection; if too close to viewport top, flip below selection
    let pillY = rect.top - pillHeight - 8;
    if (pillY < 10) {
      pillY = rect.bottom + 8;
    }

    this.pillContainer.style.left = `${Math.round(pillX)}px`;
    this.pillContainer.style.top = `${Math.round(pillY)}px`;
    this.pillContainer.style.display = 'block';

    this.pillContainer.innerHTML = `
      <div class="mindspace-pill">
        <div style="display: flex; gap: 4px; padding-right: 6px; border-right: 1px solid rgba(255, 255, 255, 0.14);">
          <div class="mindspace-color-dot ${this.currentColor === 'yellow' ? 'active' : ''}" data-color="yellow" style="background:${COLOR_MAP.yellow.hex}"></div>
          <div class="mindspace-color-dot ${this.currentColor === 'green' ? 'active' : ''}" data-color="green" style="background:${COLOR_MAP.green.hex}"></div>
          <div class="mindspace-color-dot ${this.currentColor === 'blue' ? 'active' : ''}" data-color="blue" style="background:${COLOR_MAP.blue.hex}"></div>
          <div class="mindspace-color-dot ${this.currentColor === 'coral' ? 'active' : ''}" data-color="coral" style="background:${COLOR_MAP.coral.hex}"></div>
        </div>
        <button class="mindspace-pill-btn" id="mindspace-btn-highlight" title="Highlight text">
          <span>🖊️</span> Highlight
        </button>
        <button class="mindspace-pill-btn" id="mindspace-btn-note" title="Add contextual note">
          <span>📝</span> Note
        </button>
        <button class="mindspace-pill-btn" id="mindspace-btn-save-snippet" title="Save Snippet to MindSpace">
          <span>💾</span> Save Snippet
        </button>
        <button class="mindspace-pill-btn" id="mindspace-btn-copy" title="Copy text">
          <span>📋</span>
        </button>
      </div>
    `;

    // Bind both mousedown and click to prevent blur/deselection race conditions
    const bindInteractive = (selector: string, action: (e: Event) => void) => {
      const el = this.pillContainer?.querySelector(selector);
      if (!el) return;
      const handler = (e: Event) => {
        e.preventDefault();
        e.stopPropagation();
        action(e);
      };
      el.addEventListener('mousedown', handler);
      el.addEventListener('click', handler);
    };

    this.pillContainer.querySelectorAll('.mindspace-color-dot').forEach((el) => {
      const handler = (e: Event) => {
        e.preventDefault();
        e.stopPropagation();
        const selectedColor = (el as HTMLElement).dataset.color as AnnotationColor | undefined;
        if (selectedColor) {
          this.currentColor = selectedColor;
          this.createAnnotationFromRange(range, selectedColor, null);
          this.hideSelectionPill();
        }
      };
      el.addEventListener('mousedown', handler);
      el.addEventListener('click', handler);
    });

    bindInteractive('#mindspace-btn-highlight', () => {
      this.createAnnotationFromRange(range, this.currentColor, null);
      this.hideSelectionPill();
    });

    bindInteractive('#mindspace-btn-note', async () => {
      this.hideSelectionPill();
      const createdAnn = await this.createAnnotationFromRange(range, this.currentColor, null, true);
      this.openNotePopoverForRange(range, this.currentColor, createdAnn || undefined);
    });

    bindInteractive('#mindspace-btn-save-snippet', async () => {
      const text = range.toString().trim();
      const btn = this.pillContainer?.querySelector('#mindspace-btn-save-snippet') as HTMLButtonElement | null;
      if (text) {
        const saved = await ipcRenderer.invoke('desktop:browser-save-snippet', {
          text,
          url: window.location.href,
          title: document.title,
        });
        if (saved && btn) {
          const originalHtml = btn.innerHTML;
          btn.textContent = '✓ Saved!';
          btn.style.color = '#4ade80';
          setTimeout(() => {
            btn.innerHTML = originalHtml;
            btn.style.color = '';
            this.hideSelectionPill();
          }, 650);
          return;
        }
      }
      this.hideSelectionPill();
    });

    bindInteractive('#mindspace-btn-copy', () => {
      navigator.clipboard.writeText(range.toString().trim());
      this.hideSelectionPill();
    });
  }

  private hideSelectionPill() {
    if (this.pillContainer) {
      this.pillContainer.style.display = 'none';
    }
  }

  private openNotePopoverForRange(range: Range, color: AnnotationColor, existingAnn?: AnnotationRecord) {
    this.popoverOpenedAt = Date.now();
    if (!this.popoverContainer) {
      this.popoverContainer = document.createElement('div');
      this.popoverContainer.className = 'mindspace-ui-root';
      (document.documentElement || document.body).appendChild(this.popoverContainer);
    }

    let rect = range.getBoundingClientRect();
    if (rect.width === 0 && rect.height === 0 && range.startContainer.parentElement) {
      rect = range.startContainer.parentElement.getBoundingClientRect();
    }

    const popWidth = 290;
    const popHeight = 220;
    let popX: number;
    let popY: number;

    if (rect.width > 0 && rect.height > 0) {
      const rawX = rect.left + rect.width / 2 - popWidth / 2;
      popX = Math.max(10, Math.min(window.innerWidth - popWidth - 10, rawX));
      popY = rect.bottom + 8;
      if (popY + popHeight > window.innerHeight) {
        popY = Math.max(10, rect.top - popHeight - 8);
      }
    } else {
      popX = Math.max(10, (window.innerWidth - popWidth) / 2);
      popY = Math.max(10, (window.innerHeight - popHeight) / 2);
    }

    this.popoverContainer.style.left = `${Math.round(popX)}px`;
    this.popoverContainer.style.top = `${Math.round(popY)}px`;
    this.popoverContainer.style.display = 'block';

    const exact = range.toString().trim() || existingAnn?.exactText || '';
    const noteVal = existingAnn?.note || '';
    let selectedColor: AnnotationColor = existingAnn?.color || color;

    this.popoverContainer.innerHTML = `
      <div class="mindspace-popover">
        <div style="display: flex; justify-content: space-between; align-items: center; margin-bottom: 6px;">
          <div style="display: flex; align-items: center; gap: 6px;">
            <div id="mindspace-popover-color-indicator" style="width: 10px; height: 10px; border-radius: 50%; background: ${COLOR_MAP[selectedColor].hex};"></div>
            <span style="font-weight: 600; font-size: 11px; text-transform: uppercase; letter-spacing: 0.08em; color: #ededed;">${existingAnn ? 'Edit Highlight' : 'Add Note'}</span>
          </div>
          <button id="mindspace-popover-close" style="background: transparent; border: none; color: #999999; cursor: pointer; font-size: 14px;">✕</button>
        </div>
        <div class="mindspace-quote-preview" id="mindspace-popover-quote"></div>
        <textarea class="mindspace-textarea" id="mindspace-note-text" placeholder="Add your thought, insight, or summary..."></textarea>
        <div style="display: flex; justify-content: space-between; align-items: center;">
          <div style="display: flex; gap: 4px;">
            <div class="mindspace-color-dot ${selectedColor === 'yellow' ? 'active' : ''}" data-popcolor="yellow" style="background:${COLOR_MAP.yellow.hex}"></div>
            <div class="mindspace-color-dot ${selectedColor === 'green' ? 'active' : ''}" data-popcolor="green" style="background:${COLOR_MAP.green.hex}"></div>
            <div class="mindspace-color-dot ${selectedColor === 'blue' ? 'active' : ''}" data-popcolor="blue" style="background:${COLOR_MAP.blue.hex}"></div>
            <div class="mindspace-color-dot ${selectedColor === 'coral' ? 'active' : ''}" data-popcolor="coral" style="background:${COLOR_MAP.coral.hex}"></div>
          </div>
          <div style="display: flex; gap: 6px;">
            ${existingAnn ? '<button id="mindspace-popover-delete" class="mindspace-pill-btn" style="color:#e86a5e;">Delete</button>' : ''}
            <button id="mindspace-popover-save" class="mindspace-pill-btn" style="background:#f08a59; color:#0b0b0b; font-weight: 600;">Save</button>
          </div>
        </div>
      </div>
    `;

    const quoteEl = this.popoverContainer.querySelector('#mindspace-popover-quote') as HTMLElement | null;
    if (quoteEl) {
      quoteEl.textContent = `"${exact.slice(0, 80)}${exact.length > 80 ? '…' : ''}"`;
    }

    const textarea = this.popoverContainer.querySelector('#mindspace-note-text') as HTMLTextAreaElement | null;
    if (textarea) {
      textarea.value = noteVal;
      textarea.focus();
    }

    textarea?.addEventListener('keydown', (e) => {
      if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
        e.preventDefault();
        (this.popoverContainer?.querySelector('#mindspace-popover-save') as HTMLButtonElement)?.click();
      } else if (e.key === 'Escape') {
        e.preventDefault();
        this.hidePopover();
      }
    });

    this.popoverContainer.querySelectorAll('[data-popcolor]').forEach((el) => {
      el.addEventListener('click', (e) => {
        e.stopPropagation();
        const col = (el as HTMLElement).dataset.popcolor as AnnotationColor | undefined;
        if (col) {
          selectedColor = col;
          const indicator = this.popoverContainer?.querySelector('#mindspace-popover-color-indicator') as HTMLElement | null;
          if (indicator) indicator.style.background = COLOR_MAP[selectedColor].hex;
          this.popoverContainer?.querySelectorAll('[data-popcolor]').forEach((d) => d.classList.remove('active'));
          el.classList.add('active');
        }
      });
    });

    this.popoverContainer.querySelector('#mindspace-popover-close')?.addEventListener('click', (e) => {
      e.stopPropagation();
      this.hidePopover();
    });

    this.popoverContainer.querySelector('#mindspace-popover-save')?.addEventListener('click', async (e) => {
      e.stopPropagation();
      const note = textarea?.value.trim() || null;
      if (existingAnn) {
        await ipcRenderer.invoke('desktop:db:annotations:update', existingAnn.id, {
          color: selectedColor,
          note,
        });
      } else {
        await this.createAnnotationFromRange(range, selectedColor, note);
      }
      this.hidePopover();
      await this.loadAnnotations();
    });

    this.popoverContainer.querySelector('#mindspace-popover-delete')?.addEventListener('click', async (e) => {
      e.stopPropagation();
      if (existingAnn) {
        await ipcRenderer.invoke('desktop:db:annotations:delete', existingAnn.id);
        this.annotationsMap.delete(existingAnn.id);
      }
      this.hidePopover();
      await this.loadAnnotations();
    });
  }

  private hidePopover() {
    if (this.popoverContainer) {
      this.popoverContainer.style.display = 'none';
    }
  }

  private async createAnnotationFromRange(
    range: Range,
    color: AnnotationColor,
    note: string | null,
    keepSelection = false
  ): Promise<AnnotationRecord | null> {
    const exactText = range.toString().trim();
    if (!exactText) return null;

    const { prefix, suffix } = this.extractContext(range);
    const url = window.location.href;

    // Immediately paint onto page for zero latency
    this.addRangeToHighlights(range, color);

    let createdRecord: AnnotationRecord | null = null;
    try {
      const created = await ipcRenderer.invoke('desktop:db:annotations:create', {
        url,
        exactText,
        prefixText: prefix,
        suffixText: suffix,
        color,
        note,
      });

      if (created && created.id) {
        createdRecord = {
          id: created.id,
          url,
          exactText,
          prefixText: prefix,
          suffixText: suffix,
          color,
          note,
        };
        this.annotationsMap.set(created.id, {
          annotation: createdRecord,
          range,
        });
      }

      if (!keepSelection) {
        window.getSelection()?.removeAllRanges();
      }
      this.hideSelectionPill();
      await this.loadAnnotations();
    } catch (err) {
      console.error('[MindSpace InPage] Failed to create annotation:', err);
    }
    return createdRecord;
  }

  private extractContext(range: Range): { prefix: string; suffix: string } {
    let prefix = '';
    let suffix = '';

    try {
      const startNode = range.startContainer;
      if (startNode.nodeType === Node.TEXT_NODE) {
        const textBefore = (startNode.nodeValue || '').slice(0, range.startOffset);
        prefix = textBefore.slice(-32);
      }

      const endNode = range.endContainer;
      if (endNode.nodeType === Node.TEXT_NODE) {
        const textAfter = (endNode.nodeValue || '').slice(range.endOffset);
        suffix = textAfter.slice(0, 32);
      }
    } catch {
      // Fallback
    }

    return { prefix, suffix };
  }

  private checkClickOnHighlight(e: MouseEvent) {
    if (this.annotationsMap.size === 0) return;

    let clickRange: Range | null = null;
    if (document.caretRangeFromPoint) {
      clickRange = document.caretRangeFromPoint(e.clientX, e.clientY);
    } else if ((document as any).caretPositionFromPoint) {
      const pos = (document as any).caretPositionFromPoint(e.clientX, e.clientY);
      if (pos) {
        clickRange = document.createRange();
        clickRange.setStart(pos.offsetNode, pos.offset);
        clickRange.collapse(true);
      }
    }

    for (const item of this.annotationsMap.values()) {
      if (this.isPointInRange(item.range, clickRange, e.clientX, e.clientY)) {
        this.openNotePopoverForRange(item.range, item.annotation.color, item.annotation);
        break;
      }
    }
  }

  private isPointInRange(
    targetRange: Range,
    clickRange: Range | null,
    clientX?: number,
    clientY?: number
  ): boolean {
    try {
      if (clickRange) {
        const startComparison = targetRange.compareBoundaryPoints(Range.START_TO_START, clickRange);
        const endComparison = targetRange.compareBoundaryPoints(Range.END_TO_END, clickRange);
        if (startComparison <= 0 && endComparison >= 0) {
          return true;
        }
      }

      if (typeof clientX === 'number' && typeof clientY === 'number') {
        const rects = targetRange.getClientRects();
        for (let i = 0; i < rects.length; i++) {
          const r = rects[i];
          if (
            r &&
            clientX >= r.left - 2 &&
            clientX <= r.right + 2 &&
            clientY >= r.top - 2 &&
            clientY <= r.bottom + 2
          ) {
            return true;
          }
        }
      }
    } catch {
      // Fallback
    }
    return false;
  }

  private jumpToAnnotation(annotationId: string) {
    const item = this.annotationsMap.get(annotationId);
    if (!item) {
      console.warn(`[MindSpace InPage] Cannot jump to annotation ${annotationId}: not anchored on page.`);
      return;
    }

    const element = item.range.startContainer.parentElement;
    if (element) {
      element.scrollIntoView({ behavior: 'smooth', block: 'center' });

      if (typeof (CSS as any) !== 'undefined' && (CSS as any).highlights) {
        const highlights = (CSS as any).highlights;
        const pulseHighlight = new (window as any).Highlight(item.range);
        highlights.set('mindspace-pulse', pulseHighlight);

        setTimeout(() => {
          highlights.delete('mindspace-pulse');
        }, 1800);
      }
    }
  }
}

// Instantiate and start engine
const engine = new InPageAnnotationEngine();
engine.init();
