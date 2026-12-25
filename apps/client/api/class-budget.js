// Acquire five prepaid operations per instance. Outstanding credits expire in 5 min.
let left=0, until=0, waitUntil=0, pending=null
async function refill(){
 const secret=process.env.PORTAL_USAGE_TOKEN?.trim()
 if(!secret)throw Error('not configured')
 const res=await fetch('https://learncompass2.vercel.app/api/portal-data',{
  method:'POST',cache:'no-store',redirect:'error',signal:AbortSignal.timeout(6500),
  headers:{'x-class-app':'mathrpg','x-class-token':secret}
 })
 if(!res.ok)throw Error('unavailable')
 const {units}=await res.json()
 if(!Number.isInteger(units)||units<1||units>5)throw Error('invalid')
 left=units
 until=Date.now()+300000
}
async function permitted(){
 for(;;){
  if(Date.now()<waitUntil)return false
  if(Date.now()<until&&left>0){left--;return true}
  try{
   if(!pending)pending=refill().finally(()=>{pending=null})
   await pending
  }catch{waitUntil=Date.now()+30000;return false}
 }
}

// This route receives no student records or credentials. One ticket per subscription.
export default async function handler(req,res){
  res.setHeader('Cache-Control','private, no-store')
  if(req.method!=='POST')return res.status(405).end()
  if(req.headers['sec-fetch-site']==='cross-site')return res.status(403).end()
  if(!await permitted())return res.status(429).end()
  return res.status(204).end()
}
