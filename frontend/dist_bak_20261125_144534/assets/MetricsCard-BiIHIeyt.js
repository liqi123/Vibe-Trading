import{c,j as t,h as n}from"./index-Fhx_kWau.js";import{r as m}from"./vendor-react-D1k8ZYqu.js";import{D as d,g as l,b as p,m as x}from"./formatters-DQ80KVZr.js";/**
 * @license lucide-react v1.24.0 - ISC
 *
 * This source code is licensed under the ISC license.
 * See the LICENSE file in the root directory of this source tree.
 */const u=[["path",{d:"m18 16 4-4-4-4",key:"1inbqp"}],["path",{d:"m6 8-4 4 4 4",key:"15zrgr"}],["path",{d:"m14.5 4-5 16",key:"e7oirm"}]],j=c("code-xml",u),f={positive:"text-success",neutral:"text-foreground",negative:"text-danger"},M=m.memo(function({metrics:s,compact:o=!1}){const r=d.filter(e=>s[e]!=null).map(e=>({k:e,v:s[e]}));if(r.length===0)return null;const i=o?r.slice(0,6):r;return t.jsx("div",{className:n("grid gap-1.5 rounded-xl border border-border/60 bg-muted/20 p-3",o?"grid-cols-3":"grid-cols-[repeat(auto-fit,minmax(120px,1fr))]"),children:i.map(({k:e,v:a})=>t.jsxs("div",{className:"text-center py-1",children:[t.jsx("p",{className:"text-[10px] text-muted-foreground uppercase tracking-wide font-medium",children:l(e)}),t.jsx("p",{className:n("text-sm font-bold font-mono tabular-nums mt-0.5",f[x(e,a)]),children:p(e,a)})]},e))})});export{j as C,M};
