// FIXTURE: a made-up shop page for tests. Not a real site.
export const fixture = (scriptTag: string) => `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>Fixture shop</title>
${scriptTag}
<style>body{margin:0;font:16px sans-serif}section{padding:8px}#tall{height:3000px}#box{height:80px;overflow:auto}#box div{height:600px}input,textarea{display:block;margin:4px}</style></head>
<body><section>
<label>Search <input id="normal" type="text"></label>
<textarea id="area" aria-label="Your review"></textarea>
<label>Sign-in word <input id="pw" type="password"></label>
<label>Toggled <input id="toggle" type="password"></label><button id="show" type="button" onclick="document.getElementById('toggle').type='text'">Show</button>
<label>Digits on front <input id="card" name="cardNumber" type="number"></label>
<input id="cvv" placeholder="CVV">
<input id="ac" autocomplete="cc-number">
<label>Card number <input id="bylabel"></label>
<div data-telemetry="off"><input id="off"><button id="offbtn" type="button">7</button></div>
<div class="site-excluded"><input id="excl"></div>
<label>Colour <select id="sel"><option>red</option><option>blue</option></select></label>
<label><input id="chk" type="checkbox"> Agree</label>
<button id="btn" type="button"><b id="btnicon">Go</b></button>
<a id="nav" href="#" onclick="event.preventDefault();history.pushState({},'',this.dataset.to)" data-to="/item/42?ref=x">Item</a>
<div id="open"></div><div id="closed"></div><closed-box id="closedbox"></closed-box>
<div id="box"><div>inner</div></div>
</section><div id="tall"></div>
<script>
  document.getElementById('open').attachShadow({mode:'open'}).innerHTML='<input id="sn"><input id="sp" type="password"><button id="sb" type="button">show</button>';
  const r=document.getElementById('open').shadowRoot; r.getElementById('sb').onclick=()=>{r.getElementById('sp').type='text'};
  for (const id of ['closed','closedbox']) { const c=document.getElementById(id).attachShadow({mode:'closed'}); c.innerHTML='<input type="password">'; window['focus_'+id]=()=>c.querySelector('input').focus(); }
  window.pageErrors=[]; addEventListener('error',e=>pageErrors.push(e.message)); addEventListener('unhandledrejection',e=>pageErrors.push(String(e.reason)));
</script></body></html>`
