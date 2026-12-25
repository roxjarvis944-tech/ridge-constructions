/* ===================================================================
 * The line at the top: what is past its hour.
 *
 * The Hour Clock has always known what is late. It has never said so
 * unless somebody opened the screen and looked, and a forgotten
 * requisition is forgotten precisely because nobody is looking. In the
 * office's own FMS, 390 of 2,402 requests never reached "Done" — one in
 * six — and that is where they went.
 *
 * So it is said out loud, above everything, on every screen. It names
 * how many are past their hour, how many are on the reader's own desk,
 * and whose desk is holding up the most. It is a button: pressing it
 * opens the list.
 *
 * Nothing is shown when nothing is late. A strip that is always there
 * is a strip nobody reads.
 *
 * This lives alongside the page rather than inside it, like the house
 * style does, so Index.html is untouched and this comes off by deleting
 * one file.
 * =================================================================== */
(function(){
  'use strict';

  var EVERY = 4 * 60 * 1000;      // looked at again every four minutes
  var el = null, timer = null, asked = false;

  function css(){
    if (document.getElementById('late-strip-style')) return;
    var s = document.createElement('style');
    s.id = 'late-strip-style';
    s.textContent = [
      '.late-strip{display:flex;align-items:center;gap:12px;margin:0 0 16px;padding:12px 16px;',
      '  border-radius:12px;border:1px solid #F6C9C9;background:#FDF0F0;color:#8E2020;',
      '  font-size:13.5px;cursor:pointer;transition:.15s;}',
      '.late-strip:hover{background:#FBE6E6;}',
      '.late-strip.warn{border-color:#F6DCB8;background:#FDF5E8;color:#8A5612;}',
      '.late-strip.warn:hover{background:#FBEDD8;}',
      '.late-strip .late-mark{flex:0 0 auto;width:26px;height:26px;border-radius:8px;',
      '  display:flex;align-items:center;justify-content:center;background:#E0344B;color:#fff;',
      '  font-size:14px;font-weight:700;}',
      '.late-strip.warn .late-mark{background:#E07B1A;}',
      '.late-strip b{font-weight:700;}',
      '.late-strip .late-go{margin-left:auto;font-weight:600;opacity:.75;white-space:nowrap;}'
    ].join('');
    document.head.appendChild(s);
  }

  /** Office minutes, said the way a person would say them. */
  function spell(mins){
    mins = Math.round(Number(mins) || 0);
    if (mins < 60) return mins + ' minutes';
    var h = Math.floor(mins / 60), m = mins % 60;
    if (h < 9) return h + 'h' + (m ? ' ' + m + 'm' : '');
    var d = Math.floor(h / 9);           // a working day, near enough, for reading
    return d + (d === 1 ? ' working day' : ' working days');
  }

  function host(){
    // Above everything in the main column, whichever screen is open.
    return document.querySelector('.content') ||
           document.querySelector('.main') ||
           document.getElementById('appShell');
  }

  function draw(d){
    var parent = host();
    if (!parent) return;
    if (!d || !d.total){
      if (el && el.parentNode) el.parentNode.removeChild(el);
      el = null;
      return;
    }
    css();
    if (!el){
      el = document.createElement('div');
      el.className = 'late-strip';
      el.onclick = function(){
        // The Work Sheet is the list; the clock is the detail behind it.
        try {
          if (typeof showSection === 'function'){
            showSection(document.getElementById('sec-worksheet') ? 'worksheet' : 'clock',
                        'Past their hour');
          }
        } catch (e){}
      };
      parent.insertBefore(el, parent.firstChild);
    }

    var bad = d.threeDays > 0 || d.aDay > 0;
    el.className = 'late-strip' + (bad ? '' : ' warn');

    var bits = [];
    bits.push('<b>' + d.total + '</b> past their hour');
    if (d.mine) bits.push('<b>' + d.mine + '</b> on your desk');
    if (d.threeDays) bits.push('<b>' + d.threeDays + '</b> over three working days');
    else if (d.aDay) bits.push('<b>' + d.aDay + '</b> over a working day');
    if (d.worstDesk && d.worstCount > 1){
      bits.push('most of it with <b>' + esc(d.worstDesk) + '</b>');
    }

    el.innerHTML =
      '<span class="late-mark">!</span>' +
      '<span>' + bits.join(' &middot; ') +
      (d.oldest ? ' &middot; the oldest by ' + spell(d.oldest) : '') + '</span>' +
      '<span class="late-go">Open the list &rarr;</span>';
  }

  function esc(t){
    return String(t == null ? '' : t)
      .replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;');
  }

  function look(){
    // Only once somebody is signed in and the page is ready to be told.
    if (typeof TOKEN === 'undefined' || !TOKEN) return;
    if (typeof gsrun !== 'function') return;
    try {
      gsrun()
        .withSuccessHandler(function(d){ asked = true; draw(d); })
        .withFailureHandler(function(){ /* the strip is never the thing that breaks a screen */ })
        .getEscalations({});
    } catch (e){ /* likewise */ }
  }

  function start(){
    if (timer) clearInterval(timer);
    timer = setInterval(look, EVERY);

    // Nobody is signed in when the page first loads, so the first read has
    // nothing to ask with. Rather than waiting out the full interval and
    // leaving a freshly signed-in person with no line at all, it looks every
    // few seconds until one read goes through, then settles down.
    var tries = 0;
    var early = setInterval(function(){
      if (asked || ++tries > 60){ clearInterval(early); return; }
      look();
    }, 2000);
    setTimeout(look, 1500);
  }

  if (document.readyState === 'loading'){
    document.addEventListener('DOMContentLoaded', start);
  } else {
    start();
  }

  // Looked at again when the person moves to another screen, so the count
  // is right straight after they have just dealt with something.
  var was = window.showSection;
  if (typeof was === 'function'){
    window.showSection = function(){
      var r = was.apply(this, arguments);
      setTimeout(look, 900);
      return r;
    };
  }
})();
