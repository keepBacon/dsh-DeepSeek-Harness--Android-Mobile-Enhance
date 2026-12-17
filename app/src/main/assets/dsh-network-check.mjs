// Public, credential-free connectivity checks; no plugin or account API
// invocation, token, request content, redirect following, or TLS override.
const TARGETS = Object.freeze([
  {id:'openai-api',url:'https://api.openai.com/v1/models'},
  {id:'chatgpt-web',url:'https://chatgpt.com/'},
  {id:'npm-registry',url:'https://registry.npmjs.org/'},
])
const codes = new Set(['ENOTFOUND','EAI_AGAIN','ETIMEDOUT','ECONNREFUSED','ECONNRESET',
  'EHOSTUNREACH','ENETUNREACH','UND_ERR_CONNECT_TIMEOUT','UND_ERR_SOCKET',
  'CERT_HAS_EXPIRED','UNABLE_TO_VERIFY_LEAF_SIGNATURE','SELF_SIGNED_CERT_IN_CHAIN',
  'DEPTH_ZERO_SELF_SIGNED_CERT','ERR_TLS_CERT_ALTNAME_INVALID'])
export function classifyConnectivity(error) {
  const code=error?.cause?.code ?? error?.code
  if (codes.has(code)) return code
  if (error?.name==='TimeoutError'||error?.name==='AbortError') return 'TIMEOUT'
  return 'CONNECTION_FAILED'
}
export async function checkPublicConnectivity(fetcher=globalThis.fetch, timeout=8000) {
  return Promise.all(TARGETS.map(async ({id,url})=>{
    const start=performance.now()
    try {
      const response=await fetcher(url,{method:'HEAD',redirect:'manual',
        credentials:'omit',cache:'no-store',signal:AbortSignal.timeout(timeout)})
      // A 401/403/429 means HTTPS was reachable, NOT that account auth,
      // quota, model access or the requested operation succeeded.
      if(response.body) await response.body.cancel().catch(()=>{})
      return {id,reachable:true,httpStatus:response.status,elapsedMs:Math.round(performance.now()-start)}
    } catch(error) {
      return {id,reachable:false,error:classifyConnectivity(error),elapsedMs:Math.round(performance.now()-start)}
    }
  }))
}
if (process.argv[2]==='--probe') {
  process.stdout.write(JSON.stringify(await checkPublicConnectivity())+'\n')
}
