import { useEffect, useRef } from 'react';
import OctopusDashboard from './OctopusDashboard.jsx';
import './doomed-dashboard.css';

export default function DoomedDashboard() {
  const pageRef = useRef(null);
  const embersRef = useRef(null);

  useEffect(() => {
    const page = pageRef.current;
    const embersContainer = embersRef.current;
    if (!page || !embersContainer) return undefined;
    const wrappedNodes = [];
    let wordIndex = 0;
    const targets = page.querySelectorAll('h1, h2, h3, button, a, p, th, td, span');

    targets.forEach((element) => {
      if (element.closest('.doomed-page__question')) return;
      if (element.closest('svg, style, script, pre, code')) return;
      if (element.childElementCount > 0 && !element.matches('button')) return;

      const textNodes = Array.from(element.childNodes).filter(
        (node) => node.nodeType === Node.TEXT_NODE && (node.textContent ?? '').trim()
      );

      textNodes.forEach((textNode) => {
        const originalText = textNode.textContent ?? '';
        if (!originalText.trim() || originalText.trim() === '🐙') return;

        const fragment = document.createDocumentFragment();
        const parts = originalText.split(/(\s+)/);

        parts.forEach((part) => {
          if (!part) return;
          if (/^\s+$/.test(part)) {
            fragment.appendChild(document.createTextNode(part));
            return;
          }

          const span = document.createElement('span');
          span.className = 'doomed-page__word';
          span.style.setProperty('--w', wordIndex.toString());
          span.textContent = part;
          fragment.appendChild(span);
          wordIndex += 1;
        });

        const wrapper = document.createElement('span');
        wrapper.className = 'doomed-page__text-run';
        wrapper.appendChild(fragment);
        textNode.parentNode?.replaceChild(wrapper, textNode);
        wrappedNodes.push({ wrapper, text: originalText });
      });
    });

    const wordFallTimer = window.setTimeout(() => {
      page.classList.add('wordfall');
    }, 900);

    const burnTimer = window.setTimeout(() => {
      page.classList.add('burning');
    }, 5200);

    embersContainer.replaceChildren();
    for (let i = 0; i < 30; i += 1) {
      const ember = document.createElement('span');
      const size = 2 + Math.random() * 3;
      ember.className = 'doomed-page__ember';
      ember.style.left = `${Math.random() * 100}%`;
      ember.style.bottom = `${Math.random() * 30}%`;
      ember.style.animationDuration = `${4 + Math.random() * 6}s`;
      ember.style.animationDelay = `${3.5 + Math.random() * 4}s`;
      ember.style.width = `${size}px`;
      ember.style.height = `${size}px`;
      ember.style.opacity = `${0.4 + Math.random() * 0.6}`;
      embersContainer.appendChild(ember);
    }

    return () => {
      window.clearTimeout(wordFallTimer);
      window.clearTimeout(burnTimer);
      page.classList.remove('wordfall');
      page.classList.remove('burning');
      wrappedNodes.forEach(({ wrapper, text }) => {
        wrapper.replaceWith(document.createTextNode(text));
      });
      embersContainer.replaceChildren();
    };
  }, []);

  return (
    <div className="doomed-page">
      <div className="doomed-page__stage">
        <div className="doomed-page__page doomed-page__page--dashboard" id="doomed-page-copy" ref={pageRef}>
          <OctopusDashboard />
        </div>

        <div className="doomed-page__flash" aria-hidden="true" />
        <div className="doomed-page__fire" aria-hidden="true" />
        <div className="doomed-page__smoke" aria-hidden="true" />
        <div className="doomed-page__ash" aria-hidden="true" />
        <div className="doomed-page__embers" aria-hidden="true" ref={embersRef} />

        <div className="doomed-page__question" aria-live="polite">
          <h2>
            Are we doomed?
            <span className="doomed-page__cursor" />
          </h2>
        </div>
      </div>
    </div>
  );
}
