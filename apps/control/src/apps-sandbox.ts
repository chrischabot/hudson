import { isolatedAppsOrigin, normalizeOriginHost } from "./apps-origin.ts";

interface AppsSandboxEnv {
	readonly DEPLOYMENT_ORIGIN?: string;
	readonly APPS_ORIGIN?: string;
}

const SANDBOX_HTML =
	'<!doctype html><html lang=en><head><meta charset=utf-8><title>Hudson Sandbox</title></head><body><div id="hudson-app-root"></div></body></html>';

const HTML_FRAME_DOC =
	'<!doctype html><html lang=en><head><meta charset=utf-8><title>Hudson HTML Frame</title></head><body><main id="hudson-html-frame"></main><script src="/html-frame.js"></script></body></html>';

function renderHtmlFrameScript(parentOrigin: string): string {
	return [
		"(function(){",
		`var PARENT_ORIGIN=${JSON.stringify(parentOrigin)};`,
		'var root=document.getElementById("hudson-html-frame")||document.body;',
		"var sessionNonce;",
		'var blockedTags=new Set(["SCRIPT","IFRAME","FRAME","FRAMESET","OBJECT","EMBED","APPLET","META","BASE","LINK","STYLE","TEMPLATE","SVG","FOREIGNOBJECT","MATH"]);',
		"var ctrlChars=/[\\u0000-\\u001f\\u007f]+/g;",
		"var navSchemeAllow=/^(?:https?:\\/\\/|mailto:)/i;",
		"var srcSchemeAllow=/^(?:https?:\\/\\/|data:image\\/(?:png|jpe?g|gif|webp)[;,])/i;",
		"var relSlashAllow=/^\\/(?![\\/\\\\])/;",
		"var relHashQueryAllow=/^[#?]/;",
		"var relPathAllow=/^[^:\\/?#\\\\]+(?:[\\/?#]|$)/;",
		"var getDesc=Object.getOwnPropertyDescriptor;",
		'var getNodeType=getDesc(Node.prototype,"nodeType").get;',
		'var getChildNodes=getDesc(Node.prototype,"childNodes").get;',
		'var getFirstChild=getDesc(Node.prototype,"firstChild").get;',
		"var appendChild=Node.prototype.appendChild;",
		"var removeChild=Node.prototype.removeChild;",
		'var getTagName=getDesc(Element.prototype,"tagName").get;',
		'var getLocalName=getDesc(Element.prototype,"localName").get;',
		'var getAttributes=getDesc(Element.prototype,"attributes").get;',
		"var removeEl=Element.prototype.remove;",
		"var getAttr=Element.prototype.getAttribute;",
		"var removeAttr=Element.prototype.removeAttribute;",
		"var closestEl=Element.prototype.closest;",
		'var getAttrName=getDesc(Attr.prototype,"name").get;',
		'var getAttrValue=getDesc(Attr.prototype,"value").get;',
		'var getNamedLen=getDesc(NamedNodeMap.prototype,"length").get;',
		"var namedItem=NamedNodeMap.prototype.item;",
		'var getListLen=getDesc(NodeList.prototype,"length").get;',
		"var listItem=NodeList.prototype.item;",
		'var getDocBody=getDesc(Document.prototype,"body").get;',
		"var adoptNode=Document.prototype.adoptNode;",
		"var HtmlDOMParser=window.DOMParser;",
		"var docEl=document.documentElement;",
		"function isSafeNavUrl(raw){",
		'var v=String(raw||"").replace(ctrlChars,"").trim();',
		"if(!v){return true;}",
		"return navSchemeAllow.test(v)||relSlashAllow.test(v)||relHashQueryAllow.test(v)||relPathAllow.test(v);",
		"}",
		"function isSafeSrcUrl(raw){",
		'var v=String(raw||"").replace(ctrlChars,"").trim();',
		"if(!v){return true;}",
		"return srcSchemeAllow.test(v)||relSlashAllow.test(v)||relHashQueryAllow.test(v)||relPathAllow.test(v);",
		"}",
		"function sanitizeNode(node){",
		"if(getNodeType.call(node)===1){",
		'var tag=(getTagName.call(node)||"").toUpperCase();',
		'var local=(getLocalName.call(node)||"").toUpperCase();',
		"if(blockedTags.has(tag)||blockedTags.has(local)){removeEl.call(node);return;}",
		"var rawAttrs=getAttributes.call(node);",
		"var attrs=[];",
		"if(rawAttrs){var aLen=getNamedLen.call(rawAttrs);for(var ai=0;ai<aLen;ai++){attrs.push(namedItem.call(rawAttrs,ai));}}",
		"for(var i=0;i<attrs.length;i++){",
		"var a=attrs[i];",
		"var attrName=getAttrName.call(a);",
		"var n=attrName.toLowerCase();",
		"var v=getAttrValue.call(a);",
		'if(n.indexOf("on")===0||n==="formaction"||n==="srcdoc"||((n==="href"||n==="action"||n==="xlink:href")&&!isSafeNavUrl(v))||((n==="src"||n==="poster"||n==="background")&&!isSafeSrcUrl(v))){removeAttr.call(node,attrName);}',
		"}",
		"}",
		"var rawKids=getChildNodes.call(node);",
		"var kids=[];",
		"if(rawKids){var kLen=getListLen.call(rawKids);for(var ki=0;ki<kLen;ki++){kids.push(listItem.call(rawKids,ki));}}",
		"for(var j=0;j<kids.length;j++){sanitizeNode(kids[j]);}",
		"}",
		"function postToParent(payload){",
		"if(window.parent&&window.parent!==window){",
		"if(sessionNonce!==undefined){payload.nonce=sessionNonce;}",
		"window.parent.postMessage(payload,PARENT_ORIGIN);",
		"}",
		"}",
		"function postResize(){",
		"var h=Math.max(80,Math.min(4000,Math.ceil(Math.max(docEl.scrollHeight,root.scrollHeight,root.getBoundingClientRect().height))));",
		'postToParent({type:"hudson:resize",height:h});',
		"}",
		"function postAction(action,params){",
		'if(typeof action!=="string"||!action){return;}',
		'postToParent({type:"hudson:action",action:action,params:params===undefined?{}:params});',
		"}",
		"function renderHtml(html){",
		'var parser=new HtmlDOMParser();var doc=parser.parseFromString(String(html||""),"text/html");',
		"var body=getDocBody.call(doc);",
		"if(body){sanitizeNode(body);}",
		"var oldChild;",
		"while((oldChild=getFirstChild.call(root))){removeChild.call(root,oldChild);}",
		"if(body){",
		"var first;",
		"while((first=getFirstChild.call(body))){appendChild.call(root,adoptNode.call(document,first));}",
		"}",
		"postResize();",
		"}",
		'window.addEventListener("message",function(ev){',
		"if(ev.source!==window.parent||ev.origin!==PARENT_ORIGIN){return;}",
		'var msg=ev.data;if(!msg||typeof msg!=="object"||typeof msg.type!=="string"){return;}',
		'if(typeof msg.nonce==="string"){sessionNonce=msg.nonce;}',
		'if(msg.type==="hudson:theme"&&typeof msg.theme==="string"){docEl.dataset.theme=msg.theme;return;}',
		'if(msg.type==="hudson:render"&&typeof msg.html==="string"){renderHtml(msg.html);}',
		"});",
		'root.addEventListener("click",function(ev){',
		"var rawTarget=ev.target;",
		'var t=rawTarget&&getNodeType.call(rawTarget)===1?closestEl.call(rawTarget,"[data-hudson-action]"):null;',
		"if(!t){return;}",
		"ev.preventDefault();",
		'var action=getAttr.call(t,"data-hudson-action");',
		'var rawParams=getAttr.call(t,"data-hudson-params");',
		"var params={};",
		"if(rawParams){try{params=JSON.parse(rawParams);}catch(_e){params={raw:rawParams};}}",
		"postAction(action,params);",
		"});",
		'if(typeof ResizeObserver==="function"){new ResizeObserver(postResize).observe(root);}',
		'window.addEventListener("load",postResize);',
		"window.hudsonFrame={postAction:postAction,postResize:postResize,renderHtml:renderHtml};",
		"})();",
	].join("\n");
}

function buildSandboxHeaders(parentOrigin: string): Headers {
	const csp = `default-src 'none'; script-src 'self'; style-src 'unsafe-inline'; img-src https: data:; connect-src 'none'; frame-ancestors ${parentOrigin}; base-uri 'none'; form-action 'none'; sandbox allow-scripts`;
	return new Headers({
		"content-type": "text/html; charset=utf-8",
		"cache-control": "no-store",
		"content-security-policy": csp,
		"referrer-policy": "no-referrer",
		"x-content-type-options": "nosniff",
		"cross-origin-opener-policy": "same-origin",
		"cross-origin-resource-policy": "cross-origin",
	});
}

function handleAppsSandboxRequest(request: Request, env: AppsSandboxEnv): Response {
	if (request.method !== "GET" && request.method !== "HEAD") {
		return new Response(null, { status: 405, headers: { Allow: "GET, HEAD" } });
	}
	const url = new URL(request.url);
	const reqOrigin = normalizeOriginHost(request.url);
	const isolated = isolatedAppsOrigin(env.APPS_ORIGIN, env.DEPLOYMENT_ORIGIN);
	const parentOrigin = normalizeOriginHost(env.DEPLOYMENT_ORIGIN);
	if (!parentOrigin || !isolated || isolated !== reqOrigin) {
		return new Response(null, { status: 404, headers: { "cache-control": "no-store" } });
	}
	if (url.pathname === "/html-frame.js") {
		return new Response(request.method === "HEAD" ? null : renderHtmlFrameScript(parentOrigin), {
			status: 200,
			headers: new Headers({
				"content-type": "text/javascript; charset=utf-8",
				"cache-control": "no-store",
				"referrer-policy": "no-referrer",
				"x-content-type-options": "nosniff",
				"cross-origin-resource-policy": "same-origin",
			}),
		});
	}
	const isHtmlFrame = url.pathname === "/html-frame.html";
	const body = request.method === "HEAD" ? null : isHtmlFrame ? HTML_FRAME_DOC : SANDBOX_HTML;
	return new Response(body, {
		status: 200,
		headers: buildSandboxHeaders(parentOrigin),
	});
}

export const appsSandboxWorker = {
	fetch: handleAppsSandboxRequest,
};

export default appsSandboxWorker;
