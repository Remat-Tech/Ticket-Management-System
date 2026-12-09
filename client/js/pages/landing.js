// Landing page (index.html).
import { showCurrentStepPill } from '../shared/step-pills.js';

showCurrentStepPill();

// Trigger entrance/float motion on the landing page's hero boxes
var moEls = document.querySelectorAll('.mo');
if (moEls.length) {
  moEls.forEach(function (el, i) {
    var delay = Number(el.dataset.delay || i * 120);
    setTimeout(function () { el.classList.add('mo-in'); }, delay);
  });
}
