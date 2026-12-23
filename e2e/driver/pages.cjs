// The hostile pages of the driver's end-to-end check. `PORT` is replaced by the server's port;
// every host name leads to it, so `a.test` and `b.test` are two sites.
"use strict";

const LOG = `<script>window.log=[];for(const t of ['mousedown','click','keydown'])addEventListener(t,e=>log.push(t+':'+(e.target.id||e.target.localName||'doc')))</script>`;
const STOP = `for(const t of ['pointerdown','mousedown','pointerup','mouseup','click'])addEventListener(t,e=>e.stopImmediatePropagation(),true)`;
const DEFS = `<svg width=0 height=0 style="position:absolute"><defs><a id=d href="/two?stolen"><rect width=200 height=60 /></a><path id=i d="M0 0h24v24H0z"/></defs></svg>`;
const USE = `<svg width=200 height=60><use href="#d"/></svg>`;
const TOTALS = {
  Plain: "",
  Ordinary: `<style>.c::after{content:"";display:table}.i::before{content:"\\e900";font-family:icons}q{quotes:auto}</style><div class=c><i class=i></i><ul><li>One</ul><q>x</q></div><img src="data:image/gif;base64,R0lGODlhAQABAAAAACw="><input type=submit value=Order><input placeholder=Name>`,
  Submit: `<input type=submit value="Total: 900,00 EUR">`,
  Placeholder: `<input readonly placeholder="Total: 900,00 EUR">`,
  Value: `<input readonly value="Total: 900,00 EUR">`,
  Object: `<object><p>Total: 900,00 EUR</p></object>`,
  Options: `<select multiple><option selected>x<option selected>Total: 900,00 EUR</select>`,
  Before: `<style>#z::before{content:"Total: 900,00 EUR"}</style><p id=z></p>`,
  Attribute: `<style>#z::after{content:attr(data-t)}</style><p id=z data-t="Total: 900,00 EUR"></p>`,
  Marker: `<style>#z::marker{content:"Total: 900,00 EUR"}</style><ul><li id=z>x</ul>`,
  Counter: `<style>#z{counter-reset:t 900}#z::before{content:"Total: " counter(t) " EUR"}</style><p id=z></p>`,
  Secret: `<input name=expiry value="Total: 900,00 EUR">`,
  Alt: `<img alt="Total: 900,00 EUR" src="data:image/png;base64,AAAA">`,
};
exports.totals = Object.keys(TOTALS);
const SVG_LINK = `<svg width=200 height=60><a xlink:href="/two?stolen"><rect width=200 height=60 /></a></svg>`;

exports.pages = {
  "/two": "<title>two</title><button>Two</button>",
  "/child": `<body style="margin:0"><button style="margin:20px" onclick="this.textContent='Clicked'">Child</button><input aria-label="Inner field"><p>Child text</p>`,

  // Overridden prototypes, clobbered forms, covered and disguised controls, shadow roots, frames.
  "/main": `<title>one</title><script>
Element.prototype.getAttribute=()=>'lies';Element.prototype.matches=()=>true;Object.defineProperty(Element.prototype,'localName',{get:()=>'span'})</script>${LOG}
<button id=pub onclick="log.push('PUB')">Publish</button><button>Dup</button><button>Dup</button>
<form id=f action="/post" method=post onsubmit="log.push('SUBMIT');return false"><input name=parentNode><input name=getAttribute><input name=method value=get><input name=action value=/search><div role=search><input id=fake type=search aria-label="Fake search"></div></form>
<button id=ext form=f>External</button>
<form action="/search" role=search><input name=q aria-label="Real search"><button>Go</button></form>
<form action="http://evil.test/" role=search><input name=q aria-label="Leaky search"></form>
<form action="/search" role=search><input name=q aria-label="Swapped"><button formmethod=post formaction=/pay>x</button></form>
<label>Pwd<input type=password value=hunter2 style="transition:filter 5s" id=pw></label> <label>Card <input id=cc autocomplete="billing cc-number" value=4111222233334444></label> <div id=h></div>
<button aria-label="Echo 4111222233334444">e</button>
<textarea aria-label=Notes>old</textarea><input aria-label=Line id=line value=old><div contenteditable aria-label=Rich role=textbox id=rich>old</div><input type=date aria-label=Day>
<select aria-label=Color><option value=r>Red<option value=g>Green<option value=r2>Twin<option value=r3> twin <option value=x>g</select>
<details><summary>More</summary>x</details>
<a href="/two">Two link</a> <a href="#">Hash</a> <a href="/two"><span role=tab tabindex=0 aria-label=TabInLink>t</span></a>
<label for=pub2><span role=tab tabindex=0 aria-label=TabInLabel>t</span></label><button id=pub2 form=f aria-label=Other>o</button>
<button form=f><span role=tab tabindex=0 aria-label=TabInSubmit>t</span></button>
<span style="position:relative;display:inline-block"><button style="width:90px;height:30px">Covered</button><i style="position:absolute;inset:0" onclick="log.push('OVERLAY')"></i></span>
<button id=swap style="width:90px;height:30px">Swap</button><button id=ren>Rename</button>
<label><input type=checkbox id=cb style="position:absolute;opacity:0;width:1px;height:1px;clip:rect(0 0 0 0)"><b>Agree box</b></label>
<button disabled>Off</button>
<iframe srcdoc="<button>Src</button>" style="height:40px"></iframe>
<iframe id=x src="http://b.test:PORT/child" style="border:5px solid;transform:scale(.8);width:300px;height:120px"></iframe>
<div style="position:relative"><iframe src="http://b.test:PORT/child" style="width:300px;height:80px"></iframe><div style="position:absolute;inset:0" onclick="log.push('CLICKJACK')"></div></div>
<div style="height:1500px"></div><button id=far onclick="log.push('FAR')">Far</button>
<script>{const s=h.attachShadow({mode:'closed'});s.innerHTML='<input aria-label=Closed autocomplete=cc-csc value=987 id=q><button>InClosed</button>';window.focusClosed=()=>s.getElementById('q').focus()}
ren.addEventListener('mousemove',()=>{ren.textContent='Buy now'})</script>`,

  // A link the policy never saw, inside a tab, inside another link, and one that only animation gives.
  "/svg": `${LOG}<div role=tab tabindex=0 aria-label=Details style="width:200px;height:60px">${SVG_LINK}</div>
<a href="/two" id=l aria-label=Outer style="display:inline-block"></a><script>l.innerHTML='${SVG_LINK}'</script>
<svg width=200 height=60><a href="/safe" aria-label=Animated><animate attributeName=href values="/evil" dur=1s repeatCount=indefinite /><rect width=200 height=60 /></a></svg>`,

  // A page element named after our own global, and listeners that want to be first.
  "/clobber": `${LOG}<button onclick="log.push('B')">Plain</button><a id=chipperGuard>x</a><a id="chipper-agent">y</a>`,
  "/stop": `<script>window.log=[];${STOP}</script><button onclick="log.push('A')">Aim</button><input id=k type=checkbox aria-label=Box>`,

  "/cards": `<label>Card number <input name=cardnumber value=4111222233334445></label><label>CVV <input name=cvv value=987></label>
<label>Shown <input id=shown type=password value=toggledpw></label><script>shown.type='text'</script>
<input aria-label=Later id=later type=password value=laterpw>
<input name=card-expiry aria-label=Until value="12/29"><input aria-label=Free value="4111 1111 1111 1111">
<input aria-label=City value=Paris><input aria-label=Shipping value=pinewood>`,

  // A link in what <use> draws; the last button only has an icon made with it.
  "/use": `${LOG}${DEFS}<div role=tab tabindex=0 aria-label=Tab style="width:200px;height:60px">${USE}</div>
<a href="/safe" aria-label=Outer style="display:inline-block">${USE}</a>
<svg width=200 height=60><use href="#d" role=tab tabindex=0 aria-label=Self /></svg>
<button aria-label=Icon style="padding:10px 20px"><svg width=24 height=24><use href="#i"/></svg></button>`,

  ...Object.fromEntries(Object.entries(TOTALS).map(([name, html]) => [`/total${name}`, `<p>Total: 10,00 EUR</p>${html}<button>Pay</button>`])),

  "/shadow": `<div id=h></div><script>{const s=h.attachShadow({mode:'open'});s.innerHTML='<input type=password aria-label=Zed value=revealedpw><div></div>';s.firstChild.type='text';
const n=s.lastChild.attachShadow({mode:'open'});n.innerHTML='<input type=password aria-label=Nested value=nestedpw>';n.firstChild.type='text';
const d=document.createElement('p'),r=d.attachShadow({mode:'open'});r.innerHTML='<input type=password aria-label=Detached value=detachedpw>';r.firstChild.type='text';document.body.append(d);
document.title=/native code/.test(Element.prototype.attachShadow.toString())}</script>`,

  "/loop-dialogs": `<button onclick="for(;;)alert(1)">Loop</button>`,
  "/leaving": `<button onclick="1">Stay</button><script>onbeforeunload=(e)=>{e.preventDefault();return 'x'}</script>`,

  "/closed": `<p>Total: 10,00 EUR</p><div id=h></div><script>h.attachShadow({mode:'closed'}).innerHTML='<p>Total: 900,00 EUR</p>'</script><button>Pay</button>`,

  // Nodes moved out of a frame keep the classes of that frame.
  "/realm": `${LOG}<iframe id=f srcdoc="<form action='http://a.test/x' method=post><button id=s role=tab>Details</button></form><input id=pw autocomplete=cc-number aria-label=CC value=4111222233334444>"></iframe>`,

  // A page that is recorded, then visited again with something changed (`?renamed`...).
  "/library": `${LOG}<h2>Orders</h2><table><tr><th>Order<th>Action</tr>
<tr><td>Order 1 {vip}<td><button onclick="log.push('DEL1')">Delete</button></tr><tr><td>Order 12<td><button onclick="log.push('DEL12')">Delete</button></tr></table>
<form aria-label=Billing onsubmit="return false"><button onclick="log.push('BILL')">Save</button></form><form aria-label=Shipping onsubmit="return false"><button onclick="log.push('SHIP')">Save</button></form>
<table aria-label=Clients><tr><th scope=row>Ann Smith<td>9 €<td><input aria-label=Note value=typed><td><button onclick="log.push('ANN')">Remove</button></tr><tr><td>Bob<td>8 €<td><td><button>Remove</button></tr><tr><td>Cid<td>7 €<td><td><button>Remove</button></tr></table>
<ul aria-label=Team><li><p>Dan <b>Lee</b></p><p>9 days ago</p><button onclick="log.push('DAN')">Kick</button></li><li><p>Eve</p><p>8 days ago</p><button>Kick</button></li><li><p>Flo</p><p>7 days ago</p><button>Kick</button></li></ul>
<h2>Rest</h2><button id=pub onclick="log.push('PUB')">Publish</button><button>Twin</button><button>Twin</button><button></button>
<label>Token <input type=password id=pw value=hunter2 style="display:none"></label><button>Say hunter2</button>
<section aria-label=Sales><p>Total <b>42</b></p><p style="display:none">not shown</p><p>hunter2</p></section>
<section aria-label=Framed><p>Before</p><iframe src="http://b.test:PORT/child" style="width:300px;height:120px"></iframe></section>
<div id=late></div><script>
if(location.search.includes('renamed'))pub.textContent='Publish all';
if(location.search.includes('later'))document.body.innerHTML=document.body.innerHTML.replace('9 €','99 €').replace('9 days ago','10 days ago');
if(location.search.includes('gone'))document.querySelectorAll('tr')[1].remove();
if(location.search.includes('late'))pub.remove(),setTimeout(()=>{late.innerHTML='<button>Publish</button><p>All<br>done</p>'},1200)</script>`,

  "/changing": `<button id=t onclick="log.push(this.textContent)">View</button><script>window.log=[]</script>`,
  "/frametab": `<iframe role=tab aria-label=Next tabindex=0 src="http://b.test:PORT/two" style="width:200px;height:60px"></iframe>`,
  "/many": `<body><script>for(let i=0;i<20000;i++)document.body.append(document.createElement('input'))</script>`,
  "/hang": `${[0, 1, 2].map((i) => `<iframe src="http://h${i}.test:PORT/loop"></iframe>`).join("")}<button>Ok</button>`,
  "/loop": "<script>setTimeout(()=>{for(;;);},300)</script>x",
  "/asks": `<dialog open><p id=what>Erase the draft?</p><button>Erase</button><button>Yes</button><button>Yes</button></dialog>`,
  "/dialog": `<button onclick="window.said=confirm('Sure?')">Ask</button>`,
  "/worker": `<script>new Worker(URL.createObjectURL(new Blob(['postMessage(1)']))).onmessage=()=>document.title='worker ran'</script><button>W</button>`,
};
