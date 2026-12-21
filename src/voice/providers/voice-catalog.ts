import { openRouterConnection, openRouterVoiceModels } from './openrouter';
import { canonicalVoiceProvider, nativeVoiceModel } from './model-ref';
import { providerHttpError } from '../errors';
import { geminiConnection, GEMINI_VOICES } from './gemini';
import { paxaConnection } from './paxalabs-tts';
import { upstreamVoiceConnection } from './upstream';
import { createHash } from 'crypto';
// category is the provider's own voice class where it has one (ElevenLabs:
// premade / cloned / generated / professional). Auto uses it to prefer voices
// that work on every model (getpod#3476). requires_fine_tuning marks a
// professional clone that no model will speak yet; Auto never picks it.
export interface VoiceChoice { id: string; name: string; gender?: string; supported_model_ids?: string[]; category?: string; requires_fine_tuning?: true }
type Catalog = { key: () => string; list: (key: string) => Promise<VoiceChoice[]> };
const gender = (input: unknown): string | undefined => {
  const value = typeof input === 'string' ? input.trim().toLowerCase() : undefined;
  return value==='m'||value==='male'||value==='masculine' ? 'male' : value==='f'||value==='female'||value==='feminine' ? 'female' : value==='neutral'||value==='gender_neutral' ? 'neutral' : undefined;
};
type ElevenLabsVoice = { voice_id: string; name: string; category?: string; labels?: { gender?: string }; fine_tuning?: { state?: Record<string, string> } };
// ElevenLabs refuses a professional voice clone that has not finished fine-tuning for any model
// (in-band `voice_not_fine_tuned`). Premade and generated voices report no state and still speak.
const untuned = (v: ElevenLabsVoice): { requires_fine_tuning?: true } =>
  v.category === 'professional' && !Object.values(v.fine_tuning?.state ?? {}).includes('fine_tuned') ? { requires_fine_tuning: true } : {};
/** New TTS adapters register their catalog here; consumers share this provider-neutral interface. */
const catalogs: Record<string, Catalog> = {
  'managed:elevenlabs': {
    key: () => { const { base, key } = upstreamVoiceConnection('elevenlabs', true); return base.toString() + '\0' + key; },
    list: async () => {
      const { base, key } = upstreamVoiceConnection('elevenlabs', true);
      const response = await fetch(new URL('voices', base), { headers: { Authorization: `Bearer ${key}` }, signal: AbortSignal.timeout(10000), redirect: 'error' });
      if (!response.ok) throw await providerHttpError('VOICE', response);
      const body = await response.json() as {voices?:ElevenLabsVoice[]};
      if (!Array.isArray(body.voices)) throw Error('VOICE_CATALOG_UNAVAILABLE');
      return body.voices.filter(v=>typeof v.voice_id==='string'&&typeof v.name==='string').map(v=>({id:v.voice_id,name:v.name,gender:gender(v.labels?.gender),...(typeof v.category==='string'?{category:v.category}:{}),...untuned(v)}));
    },
  },
  'upstream:elevenlabs': {
    key: () => { const { base, key } = upstreamVoiceConnection(); return base.toString() + '\0' + key; },
    list: async () => {
      const { base, key } = upstreamVoiceConnection();
      const response = await fetch(new URL('voices', base), { headers: { Authorization: `Bearer ${key}` }, signal: AbortSignal.timeout(10000), redirect: 'error' });
      if (!response.ok) throw await providerHttpError('VOICE', response);
      const body = await response.json() as {voices?:ElevenLabsVoice[]};
      if (!Array.isArray(body.voices)) throw Error('VOICE_CATALOG_UNAVAILABLE');
      return body.voices.filter(v=>typeof v.voice_id==='string'&&typeof v.name==='string').map(v=>({id:v.voice_id,name:v.name,gender:gender(v.labels?.gender),...(typeof v.category==='string'?{category:v.category}:{}),...untuned(v)}));
    },
  },
  elevenlabs: {
    key: () => process.env.ELEVENLABS_API_KEY ?? '',
    list: async key => {
      const response=await fetch('https://api.elevenlabs.io/v1/voices',{headers:{'xi-api-key':key},signal:AbortSignal.timeout(10000)});
      if(!response.ok)throw await providerHttpError('VOICE', response);
      const body=await response.json() as {voices?:ElevenLabsVoice[]};
      if(!Array.isArray(body.voices))throw Error('VOICE_CATALOG_UNAVAILABLE');
      return body.voices.filter(v=>typeof v.voice_id==='string'&&typeof v.name==='string').map(v=>({id:v.voice_id,name:v.name,...(gender(v.labels?.gender)?{gender:gender(v.labels?.gender)}:{}),...(typeof v.category==='string'?{category:v.category}:{}),...untuned(v)}));
    },
  },
  cartesia: {
    key: () => process.env.CARTESIA_API_KEY ?? '',
    list: async key => {
      const voices:VoiceChoice[]=[];let cursor='';const signal=AbortSignal.timeout(15000);
      for(let page=0;page<20;page++) {
        const url=new URL('https://api.cartesia.ai/voices');url.searchParams.set('limit','100');if(cursor)url.searchParams.set('starting_after',cursor);
        const response=await fetch(url,{headers:{Authorization:`Bearer ${key}`,'Cartesia-Version':'2026-08-14'},signal});
        if(!response.ok)throw await providerHttpError('VOICE', response);
        const body=await response.json() as {data?:Array<{id:string;name:string;gender?:string}>;has_more?:boolean;next_page?:string};
        if(!Array.isArray(body.data))throw Error('VOICE_CATALOG_UNAVAILABLE');
        voices.push(...body.data.filter(v=>typeof v.id==='string'&&typeof v.name==='string').map(v=>({id:v.id,name:v.name,...(gender(v.gender)?{gender:gender(v.gender)}:{})})));
        if(!body.has_more)return voices;
        if(!body.next_page||body.next_page===cursor)throw Error('VOICE_CATALOG_UNAVAILABLE');
        cursor=body.next_page;
      }
      throw Error('VOICE_CATALOG_TOO_LARGE');
    },
  },
};
for (const provider of ['paxalabs', 'upstream:paxalabs', 'managed:paxalabs']) catalogs[provider] = {
  key: () => { const { base, key } = paxaConnection(provider); return key ? base.toString() + '\0' + key : ''; },
  list: async () => {
    const { base, key } = paxaConnection(provider);
    const response = await fetch(new URL('voices', base), { headers: { Authorization: `Bearer ${key}` }, signal: AbortSignal.timeout(10000), redirect: 'error' });
    if (!response.ok) throw await providerHttpError('VOICE', response);
    const body = await response.json() as { voices?: Array<{ id: string; name: string; gender?: string }> };
    if (!Array.isArray(body.voices)) throw Error('VOICE_CATALOG_UNAVAILABLE');
    return body.voices.filter(v => typeof v.id === 'string' && typeof v.name === 'string').map(v => ({ id: v.id, name: v.name, gender: gender(v.gender) }));
  },
};
for (const provider of ['gemini', 'upstream:gemini']) catalogs[provider] = {
  key: () => { const { base, key } = geminiConnection(provider); return key ? base.toString() + '\0' + key : ''; },
  list: async () => GEMINI_VOICES,
};
for (const provider of ['openrouter','upstream:openrouter']) catalogs[provider] = {
  key: () => {const {base,key}=openRouterConnection(provider);return key ? base.toString()+'\0'+key : '';},
  list: async () => {
    const models=await openRouterVoiceModels(provider);
    const voices=new Map<string,VoiceChoice>();
    for (const model of models) for (const id of model.supported_voices ?? []) {
      if (!voices.has(id)) voices.set(id,{id,name:id,supported_model_ids:[]});
      voices.get(id)!.supported_model_ids!.push(model.id);
    }
    return [...voices.values()];
  },
};
const cache=new Map<string,{until:number;voices?:VoiceChoice[];error?:Error}>();
const inflight=new Map<string,Promise<VoiceChoice[]>>();
function remember(key:string,entry:{until:number;voices?:VoiceChoice[];error?:Error}):void {
  if(!cache.has(key)&&cache.size>=20)cache.delete(cache.keys().next().value!);
  cache.set(key,entry);
}
export async function voiceChoices(config:{provider:string;voiceId:string;model?:string}):Promise<VoiceChoice[]> {
  config = {...config, provider: canonicalVoiceProvider(config.provider)};
  const catalog=catalogs[config.provider];if(!catalog)throw Error('VOICE_CATALOG_UNSUPPORTED');
  const credential=catalog.key();if(!credential)throw Error('VOICE_CATALOG_UNAVAILABLE');
  const key=createHash('sha256').update(config.provider+'\0'+credential).digest('hex');
  const compatible = (voices:VoiceChoice[]) => config.model ? voices.filter(v => !v.supported_model_ids || v.supported_model_ids.includes(nativeVoiceModel(config.provider,config.model!))) : voices;
  const cached=cache.get(key);
  if(cached&&cached.until>Date.now()){if(cached.error)throw cached.error;return compatible(cached.voices!);}
  // Callers that arrive while a request is open share it instead of opening another.
  let pending=inflight.get(key);
  if(!pending){
    pending=(async()=>{
      // A fetch signal can fire while response.json() is reading a body without
      // settling that promise. Keep the catalog's deadline independent of fetch.
      let timer: ReturnType<typeof setTimeout> | undefined;
      const deadline = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(Error('VOICE_CATALOG_TIMEOUT')), config.provider === 'cartesia' ? 15000 : 10000);
      });
      try {
        const voices = await Promise.race([catalog.list(credential), deadline]);
        remember(key,{until:Date.now()+300000,voices});
        return voices;
      } catch (error) {
        // A stalled provider would otherwise cost every voice turn another full deadline.
        if((error as Error).message==='VOICE_CATALOG_TIMEOUT')remember(key,{until:Date.now()+30000,error:error as Error});
        throw error;
      } finally { if (timer) clearTimeout(timer); inflight.delete(key); }
    })();
    inflight.set(key,pending);
  }
  return compatible(await pending);
}

// Keep Auto stable for this gateway process, separately for each provider/account.
const automatic = new Map<string, VoiceChoice>();
// Voices the provider refused for a model despite the catalog. Auto skips them for the rest of this process.
const refused = new Set<string>();
function autoKey(config: {provider: string; model?: string}): string {
  const catalog = catalogs[config.provider];
  if (!catalog) throw Error('VOICE_CATALOG_UNSUPPORTED');
  const credential = catalog.key();
  if (!credential) throw Error('VOICE_CATALOG_UNAVAILABLE');
  return createHash('sha256').update(config.provider + '\0' + credential + '\0' + (config.model ?? '')).digest('hex');
}
export async function resolveVoiceId(config: {provider: string; voiceId: string; model?: string}): Promise<string> {
  config = {...config, provider: canonicalVoiceProvider(config.provider)};
  if (config.voiceId.trim()) return config.voiceId.trim();
  const key = autoKey(config);
  const selected = automatic.get(key);
  if (selected) return selected.id;
  const allVoices = await voiceChoices(config);
  const model = config.model ? nativeVoiceModel(config.provider,config.model) : undefined;
  const voices = allVoices.filter(v => !v.supported_model_ids || (model && v.supported_model_ids.includes(model)));
  // Prefer the provider's stock voices when it marks them (ElevenLabs
  // category 'premade'): they work on every model. A professional voice that
  // is not fine-tuned for the model is rejected with voice_not_fine_tuned, so
  // picking one made Auto silently unusable (getpod#3476).
  // Professional clones that are not fine-tuned, and voices the provider
  // already refused for this model, are never candidates (#670).
  const usable = voices.filter(v => v.id.trim() && !v.requires_fine_tuning && !refused.has(key + '\0' + v.id));
  const premade = usable.filter(v => v.category === 'premade');
  // Catalog ordering can change between requests. Sort IDs instead of picking
  // whichever voice the provider happens to return first.
  const choice = (premade.length ? premade : usable).slice().sort((a,b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0)[0];
  if (!choice) throw Error('VOICE_CATALOG_UNAVAILABLE');
  if (automatic.size >= 100) automatic.delete(automatic.keys().next().value!);
  automatic.set(key, choice);
  return choice.id;
}
/** Auto picked a voice the provider then refused for this model: never pick it again in this process.
 * Only for an Auto selection; a voice the user chose is reported, not replaced. */
export function refuseAutoVoice(config: {provider: string; model?: string}, voiceId: string): void {
  config = {...config, provider: canonicalVoiceProvider(config.provider)};
  const key = autoKey(config);
  if (refused.size >= 500) refused.delete(refused.values().next().value!);
  refused.add(key + '\0' + voiceId);
  if (automatic.get(key)?.id === voiceId) automatic.delete(key);
}
