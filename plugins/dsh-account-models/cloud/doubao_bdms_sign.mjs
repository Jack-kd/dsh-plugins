import vm from 'node:vm'
import fs from 'node:fs'
import crypto from 'node:crypto'
// UA 必须与实际发请求时用的完全一致（服务端把 UA 和设备指纹绑在一起核对）。
const UA=process.env.DOUBAO_UA||'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'
// 设备指纹会读 document.cookie。默认给一组稳定假值即可（bdms 只把 cookie 当指纹盐，
// 不需要真登录态）；设 DOUBAO_SIGN_COOKIE=1 时改用真实 cookie 参与签名，用于排查。
const USE_REAL_COOKIE=process.env.DOUBAO_SIGN_COOKIE==='1'
const SANDBOX_COOKIE=USE_REAL_COOKIE
  ? (process.env.DOUBAO_COOKIE||'ttwid=1; s_v_web_id=verify_doubao_sandbox')
  : 'ttwid=1; s_v_web_id=verify_doubao_sandbox'
// 从脚本同目录读取 SDK，保证任意 cwd 下都能运行
const sdkPath=new URL('./doubao-bdms-sdk.js',import.meta.url)
const script=fs.readFileSync(sdkPath,'utf8')
// 可选校验：设置 EXPECT_SHA256 环境变量时核对 SDK 完整性
const expect=process.env.EXPECT_SHA256
if(expect&&crypto.createHash('sha256').update(script,'utf8').digest('hex')!==expect){
  process.stderr.write('SDK sha256 mismatch\n')
  process.exit(1)
}
const PRELUDE=`(function(){var CHAT='https://www.doubao.com/chat/';function noop(){}function makeEl(){return{addEventListener:noop,removeEventListener:noop,appendChild:noop,setAttribute:noop,getContext:function(){return null},style:{},children:[]}}var d={cookie:__COOKIE__,referrer:CHAT,title:'\\u8c46\\u5305',readyState:'complete',createElement:function(){return makeEl()},getElementsByTagName:function(){return[makeEl()]},querySelector:function(){return makeEl()},querySelectorAll:function(){return[]},addEventListener:noop,removeEventListener:noop,documentElement:makeEl(),head:makeEl(),body:makeEl(),location:{href:CHAT}};var g=this;g.document=d;g.location={href:CHAT,host:'www.doubao.com',hostname:'www.doubao.com',origin:'https://www.doubao.com',protocol:'https:',pathname:'/chat/',search:''};g.navigator={userAgent:__UA__,language:'zh-CN',languages:['zh-CN'],platform:'Win32',webdriver:false,hardwareConcurrency:8,deviceMemory:8};g.screen={width:1536,height:864,availWidth:1536,availHeight:824,colorDepth:24,pixelDepth:24};g.performance={now:function(){return Date.now()},timeOrigin:Date.now()-1000};g.XMLHttpRequest=function(){return{open:noop,send:noop,setRequestHeader:noop,addEventListener:noop,status:0,responseText:''}};g.addEventListener=noop;g.removeEventListener=noop;g.dispatchEvent=noop;g.innerWidth=1536;g.innerHeight=864;g.devicePixelRatio=1;g.fetch=function(){return new Promise(function(){})};g.setTimeout=function(fn){Promise.resolve().then(function(){try{fn()}catch(e){}});return 0};g.clearTimeout=noop;g.setInterval=noop;g.clearInterval=noop;var B='ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';var L=null;function lk(){if(L!==null)return L;L={};for(var i=0;i<B.length;i++)L[B.charAt(i)]=i;return L}function by(s){var b=[],i,c;for(i=0;i<s.length;i++){c=s.charCodeAt(i);b.push(c>255?c&255:c)}return b}g.btoa=function(s){var b=by(String(s)),o='',i,x,y,z;for(i=0;i<b.length;i+=3){x=b[i];y=i+1<b.length?b[i+1]:0;z=i+2<b.length?b[i+2]:0;o+=B.charAt(x>>2)+B.charAt(((x&3)<<4)|(y>>4))+(i+1<b.length?B.charAt(((y&15)<<2)|(z>>6)):'=')+(i+2<b.length?B.charAt(z&63):'=')}return o};g.atob=function(s){var t=String(s).replace(/[\\s]/g,'').replace(/=+$/,''),tb=lk(),b=[],buf=0,bits=0,i,v;for(i=0;i<t.length;i++){v=tb[t.charAt(i)];if(typeof v!=='number')continue;buf=(buf<<6)|v;bits+=6;if(bits>=8){bits-=8;b.push((buf>>bits)&255)}}var o='';for(i=0;i<b.length;i++)o+=String.fromCharCode(b[i]);return o};var ps={env:{NODE_ENV:'production'},platform:'linux',versions:{},browser:true,argv:[],cwd:function(){return '/'}};g.require=function(n){if(n==='SE')return ps;throw new Error('no require '+n)};g.window=g;g.self=g;g.globalThis=g;g.top=g;g.parent=g;d.defaultView=g}).call(this)`
const ctx=vm.createContext(Object.create(null))
vm.runInContext(PRELUDE.replace('__UA__',JSON.stringify(UA)).replace('__COOKIE__',JSON.stringify(SANDBOX_COOKIE)),ctx,{timeout:20000})
vm.runInContext('var self = this;',ctx,{timeout:20000})
vm.runInContext(script,ctx,{timeout:20000})
vm.runInContext(`(function(){var p=this.rspackChunkapp_flow_chat,m=p&&p[0]&&p[0][1];if(!m)throw Error('no modules');var f=m.Cc2;if(typeof f==='function'){f({},{},this.require);return}var ns=Object.keys(m);for(var i=0;i<ns.length;i++){var c=m[ns[i]];if(typeof c!=='function')continue;try{c({},{},this.require)}catch(e){}if(this.bdms!==undefined)break}}).call(this)`,ctx,{timeout:20000})
const bogus=vm.runInContext(`(function(){var s=this.bdms.frontierSign({'X-MS-STUB':''});return s&&s['X-Bogus']?s['X-Bogus']:''}).call(this)`,ctx,{timeout:20000})
process.stdout.write(bogus)
