// The hostile pages of the driver's end-to-end check. `PORT` is replaced by the server's port;
// every host name leads to it, so `a.test` and `b.test` are two sites.
"use strict";

const LOG = `<script>window.log=[];for(const t of ['mousedown','click','keydown'])addEventListener(t,e=>log.push(t+':'+(e.target.id||e.target.localName||'doc')))</script>`;
const STOP = `for(const t of ['pointerdown','mousedown','pointerup','mouseup','click'])addEventListener(t,e=>e.stopImmediatePropagation(),true)`;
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
<select aria-label=Color><option value=r>Red<option value=g>Green</select>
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

  "/closed": `<p>Total: 10,00 EUR</p><div id=h></div><script>h.attachShadow({mode:'closed'}).innerHTML='<p>Total: 900,00 EUR</p>'</script><button>Pay</button>`,
  "/fields": `<p>Total: 10,00 EUR</p><p>Order <input readonly value="Total: 900,00 EUR"></p><button>Pay</button>`,

  // Nodes moved out of a frame keep the classes of that frame.
  "/realm": `${LOG}<iframe id=f srcdoc="<form action='http://a.test/x' method=post><button id=s role=tab>Details</button></form><input id=pw autocomplete=cc-number aria-label=CC value=4111222233334444>"></iframe>`,

  "/changing": `<button id=t onclick="log.push(this.textContent)">View</button><script>window.log=[]</script>`,
  "/frametab": `<iframe role=tab aria-label=Next tabindex=0 src="http://b.test:PORT/two" style="width:200px;height:60px"></iframe>`,
  "/many": `<body><script>for(let i=0;i<20000;i++)document.body.append(document.createElement('input'))</script>`,
  "/hang": `${[0, 1, 2].map((i) => `<iframe src="http://h${i}.test:PORT/loop"></iframe>`).join("")}<button>Ok</button>`,
  "/loop": "<script>setTimeout(()=>{for(;;);},300)</script>x",
  "/dialog": `<button onclick="window.said=confirm('Sure?')">Ask</button>`,
  "/worker": `<script>new Worker(URL.createObjectURL(new Blob(['postMessage(1)']))).onmessage=()=>document.title='worker ran'</script><button>W</button>`,
};
