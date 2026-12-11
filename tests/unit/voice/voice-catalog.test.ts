import { voiceChoices, resolveVoiceId, refuseAutoVoice } from '../../../src/voice/providers/voice-catalog';
afterEach(()=>jest.restoreAllMocks());
test('ElevenLabs catalog sanitizes metadata and caches real voices without inventing missing defaults',async()=>{
 const old=process.env.ELEVENLABS_API_KEY;process.env.ELEVENLABS_API_KEY='catalog-test';
 const fetcher=jest.spyOn(global,'fetch').mockResolvedValue({ok:true,json:async()=>({voices:[{voice_id:'other',name:'Other',labels:{gender:'female'},secret:'omit'}]})} as Response);
 try{expect(await voiceChoices({provider:'elevenlabs',voiceId:'missing'})).toEqual([{id:'other',name:'Other',gender:'female'}]);await voiceChoices({provider:'elevenlabs',voiceId:'missing'});expect(fetcher).toHaveBeenCalledTimes(1);}
 finally{if(old===undefined)delete process.env.ELEVENLABS_API_KEY;else process.env.ELEVENLABS_API_KEY=old;}
});
test('Cartesia reads all catalog pages, normalizes gender and never reuses another provider catalog',async()=>{
 const old=process.env.CARTESIA_API_KEY;process.env.CARTESIA_API_KEY='catalog-test';
 const fetcher=jest.spyOn(global,'fetch').mockResolvedValueOnce({ok:true,json:async()=>({data:[{id:'a',name:'Alpha',gender:' FEMALE '}],has_more:true,next_page:'a'})} as Response).mockResolvedValueOnce({ok:true,json:async()=>({data:[{id:'b',name:'Beta',gender:'Male'}],has_more:false})} as Response);
 try{expect(await voiceChoices({provider:'cartesia',voiceId:'a'})).toEqual([{id:'a',name:'Alpha',gender:'female'},{id:'b',name:'Beta',gender:'male'}]);expect(String(fetcher.mock.calls[1][0])).toContain('starting_after=a');expect(fetcher.mock.calls[0][1]?.headers).toMatchObject({'Cartesia-Version':'2026-08-14'});}
 finally{if(old===undefined)delete process.env.CARTESIA_API_KEY;else process.env.CARTESIA_API_KEY=old;}
});
test('unsupported providers report unavailable instead of offering a made-up voice',async()=>{
 const fetcher=jest.spyOn(global,'fetch');await expect(voiceChoices({provider:'unsupported',voiceId:'configured'})).rejects.toThrow('VOICE_CATALOG_UNSUPPORTED');expect(fetcher).not.toHaveBeenCalled();
});

test('Auto uses a stable ID, ignores ordering, and explicit choices bypass the catalog', async () => {
 const old=process.env.ELEVENLABS_API_KEY;process.env.ELEVENLABS_API_KEY='auto-test';
 const fetcher=jest.spyOn(global,'fetch').mockResolvedValue({ok:true,json:async()=>({voices:[{voice_id:'z',name:'Z'},{voice_id:'a',name:'A'}]})} as Response);
 try {
  expect(await resolveVoiceId({provider:'elevenlabs',voiceId:'chosen'})).toBe('chosen');
  expect(fetcher).not.toHaveBeenCalled();
  expect(await resolveVoiceId({provider:'elevenlabs',voiceId:''})).toBe('a');
  fetcher.mockRejectedValue(Error('offline'));
  expect(await resolveVoiceId({provider:'elevenlabs',voiceId:''})).toBe('a');
  process.env.ELEVENLABS_API_KEY='different-account';
  await expect(resolveVoiceId({provider:'elevenlabs',voiceId:''})).rejects.toThrow('offline');
  fetcher.mockResolvedValue({ok:true,json:async()=>({voices:[]})} as Response);
  await expect(resolveVoiceId({provider:'elevenlabs',voiceId:''})).rejects.toThrow('VOICE_CATALOG_UNAVAILABLE');
 } finally { if(old===undefined)delete process.env.ELEVENLABS_API_KEY;else process.env.ELEVENLABS_API_KEY=old; }
});

test('Gemini catalog retains documented genders for every voice', async () => {
 const previous = process.env.GEMINI_API_KEY;
 process.env.GEMINI_API_KEY = 'gender-catalog-fixture';
 try {
  const voices = await voiceChoices({provider:'gemini',voiceId:''});
  expect(voices).toHaveLength(30);
  expect(voices.filter(v=>v.gender==='female')).toHaveLength(14);
  expect(voices.filter(v=>v.gender==='male')).toHaveLength(16);
  expect(voices).toEqual(expect.arrayContaining([{id:'Kore',name:'Kore',gender:'female'},{id:'Puck',name:'Puck',gender:'male'}]));
 } finally { if(previous===undefined) delete process.env.GEMINI_API_KEY; else process.env.GEMINI_API_KEY=previous; }
});

test('a voice catalog whose response body never settles rejects at its deadline', async () => {
 const old=process.env.ELEVENLABS_API_KEY; process.env.ELEVENLABS_API_KEY='stalled-body-test';
 const fetcher=jest.spyOn(global,'fetch').mockResolvedValue({ok:true,json:()=>new Promise(()=>{})} as unknown as Response);
 jest.useFakeTimers();
 try {
  const result=voiceChoices({provider:'elevenlabs',voiceId:'fixture'}).then(()=> 'resolved',()=> 'rejected');
  await jest.advanceTimersByTimeAsync(9999);
  expect(await Promise.race([result,Promise.resolve('pending')])).toBe('pending');
  await jest.advanceTimersByTimeAsync(1);
  expect(await result).toBe('rejected');
 } finally { jest.useRealTimers(); fetcher.mockRestore(); if(old===undefined)delete process.env.ELEVENLABS_API_KEY;else process.env.ELEVENLABS_API_KEY=old; }
});

test('a stalled catalog is requested once and its timeout is reused briefly', async () => {
 const old=process.env.ELEVENLABS_API_KEY; process.env.ELEVENLABS_API_KEY='stalled-shared-test';
 const fetcher=jest.spyOn(global,'fetch').mockResolvedValue({ok:true,json:()=>new Promise(()=>{})} as unknown as Response);
 jest.useFakeTimers();
 try {
  const first=voiceChoices({provider:'elevenlabs',voiceId:''}), second=voiceChoices({provider:'elevenlabs',voiceId:''});
  const settled=Promise.allSettled([first,second]);
  await jest.advanceTimersByTimeAsync(10000);
  expect((await settled).map(r=>r.status==='rejected'&&(r.reason as Error).message)).toEqual(['VOICE_CATALOG_TIMEOUT','VOICE_CATALOG_TIMEOUT']);
  expect(fetcher).toHaveBeenCalledTimes(1);
  await expect(voiceChoices({provider:'elevenlabs',voiceId:''})).rejects.toThrow('VOICE_CATALOG_TIMEOUT');
  expect(fetcher).toHaveBeenCalledTimes(1);
  await jest.advanceTimersByTimeAsync(30000);
  fetcher.mockResolvedValue({ok:true,json:async()=>({voices:[{voice_id:'back',name:'Back'}]})} as Response);
  expect(await voiceChoices({provider:'elevenlabs',voiceId:''})).toEqual([{id:'back',name:'Back'}]);
  expect(fetcher).toHaveBeenCalledTimes(2);
 } finally { jest.useRealTimers(); fetcher.mockRestore(); if(old===undefined)delete process.env.ELEVENLABS_API_KEY;else process.env.ELEVENLABS_API_KEY=old; }
});

test('Auto prefers premade ElevenLabs voices over a smaller-ID professional voice (getpod#3476)', async () => {
 const old=process.env.ELEVENLABS_API_KEY;process.env.ELEVENLABS_API_KEY='auto-premade-test';
 const fetcher=jest.spyOn(global,'fetch').mockResolvedValue({ok:true,json:async()=>({voices:[
  {voice_id:'7XW5JhaNn90bnFojQ5DA',name:'Mali - Natural & Clear Thai Voice',category:'professional'},
  {voice_id:'pNInz6obpgDQGcFmaJgB',name:'Adam',category:'premade'},
  {voice_id:'EXAVITQu4vr4xnSDxMaL',name:'Sarah',category:'premade'},
 ]})} as Response);
 try {
  expect(await resolveVoiceId({provider:'elevenlabs',voiceId:''})).toBe('EXAVITQu4vr4xnSDxMaL');
  const listed=await voiceChoices({provider:'elevenlabs',voiceId:''});
  expect(listed.find(v=>v.id==='7XW5JhaNn90bnFojQ5DA')?.category).toBe('professional');
 } finally { fetcher.mockRestore(); if(old===undefined)delete process.env.ELEVENLABS_API_KEY;else process.env.ELEVENLABS_API_KEY=old; }
});

test('Auto keeps the smallest-ID rule when the catalog has no premade voices', async () => {
 const old=process.env.ELEVENLABS_API_KEY;process.env.ELEVENLABS_API_KEY='auto-no-premade-test';
 const fetcher=jest.spyOn(global,'fetch').mockResolvedValue({ok:true,json:async()=>({voices:[{voice_id:'b',name:'B',category:'cloned'},{voice_id:'a',name:'A'}]})} as Response);
 try { expect(await resolveVoiceId({provider:'elevenlabs',voiceId:''})).toBe('a'); }
 finally { fetcher.mockRestore(); if(old===undefined)delete process.env.ELEVENLABS_API_KEY;else process.env.ELEVENLABS_API_KEY=old; }
});

// Shapes from the managed ElevenLabs /voices catalog: a professional clone with no finished
// fine-tune (refused in-band with voice_not_fine_tuned), a tuned professional clone, a generated voice.
const untunedCatalog = {voices:[
 {voice_id:'7XW5JhaNn90bnFojQ5DA',name:'Mali',category:'professional',fine_tuning:{state:{}}},
 {voice_id:'MYZYcGOqrkYQcwDunXl7',name:'HammyTH',category:'professional',fine_tuning:{state:{eleven_v4:'fine_tuned'}}},
 {voice_id:'nealpwJT5tCyJFKDzEq8',name:'Aom',category:'generated',fine_tuning:{state:{}}},
]};
test('Auto skips a professional voice that has not finished fine-tuning, but still lists it and keeps an explicit choice', async () => {
 const old=process.env.ELEVENLABS_API_KEY;process.env.ELEVENLABS_API_KEY='untuned-test';
 jest.spyOn(global,'fetch').mockResolvedValue({ok:true,json:async()=>untunedCatalog} as Response);
 try {
  const config={provider:'elevenlabs',voiceId:'',model:'eleven_v3_conversational'};
  expect(await resolveVoiceId(config)).toBe('MYZYcGOqrkYQcwDunXl7');
  expect(await voiceChoices(config)).toEqual([
   // #703 also passes the provider category through for Auto's premade preference.
   {id:'7XW5JhaNn90bnFojQ5DA',name:'Mali',category:'professional',requires_fine_tuning:true},
   {id:'MYZYcGOqrkYQcwDunXl7',name:'HammyTH',category:'professional'},
   {id:'nealpwJT5tCyJFKDzEq8',name:'Aom',category:'generated'},
  ]);
  expect(await resolveVoiceId({...config,voiceId:'7XW5JhaNn90bnFojQ5DA'})).toBe('7XW5JhaNn90bnFojQ5DA');
 } finally { if(old===undefined)delete process.env.ELEVENLABS_API_KEY;else process.env.ELEVENLABS_API_KEY=old; }
});
test('a refused Auto voice moves Auto to the next stable voice for that model only, and never replaces an explicit choice', async () => {
 const old=process.env.ELEVENLABS_API_KEY;process.env.ELEVENLABS_API_KEY='refused-test';
 jest.spyOn(global,'fetch').mockResolvedValue({ok:true,json:async()=>untunedCatalog} as Response);
 try {
  const config={provider:'elevenlabs',voiceId:'',model:'eleven_v3_conversational'};
  expect(await resolveVoiceId(config)).toBe('MYZYcGOqrkYQcwDunXl7');
  refuseAutoVoice(config,'MYZYcGOqrkYQcwDunXl7');
  expect(await resolveVoiceId(config)).toBe('nealpwJT5tCyJFKDzEq8');
  expect(await resolveVoiceId(config)).toBe('nealpwJT5tCyJFKDzEq8');
  expect(await resolveVoiceId({...config,model:'eleven_flash_v2_5'})).toBe('MYZYcGOqrkYQcwDunXl7');
  expect(await resolveVoiceId({...config,voiceId:'MYZYcGOqrkYQcwDunXl7'})).toBe('MYZYcGOqrkYQcwDunXl7');
  refuseAutoVoice(config,'nealpwJT5tCyJFKDzEq8');
  await expect(resolveVoiceId(config)).rejects.toThrow('VOICE_CATALOG_UNAVAILABLE');
 } finally { if(old===undefined)delete process.env.ELEVENLABS_API_KEY;else process.env.ELEVENLABS_API_KEY=old; }
});

test('combined: Auto prefers premade voices, skips refused ones among them, then falls back to a usable non-premade voice', async () => {
 const old=process.env.ELEVENLABS_API_KEY;process.env.ELEVENLABS_API_KEY='premade-refused-test';
 const fetcher=jest.spyOn(global,'fetch').mockResolvedValue({ok:true,json:async()=>({voices:[
  {voice_id:'0untuned',name:'Untuned',category:'professional',fine_tuning:{state:{}}},
  {voice_id:'1tuned',name:'Tuned',category:'professional',fine_tuning:{state:{eleven_v3_conversational:'fine_tuned'}}},
  {voice_id:'2premade',name:'Premade A',category:'premade'},
  {voice_id:'3premade',name:'Premade B',category:'premade'},
 ]})} as Response);
 try {
  const config={provider:'elevenlabs',voiceId:'',model:'eleven_v3_conversational'};
  expect(await resolveVoiceId(config)).toBe('2premade');
  refuseAutoVoice(config,'2premade');
  expect(await resolveVoiceId(config)).toBe('3premade');
  refuseAutoVoice(config,'3premade');
  expect(await resolveVoiceId(config)).toBe('1tuned');
 } finally { fetcher.mockRestore(); if(old===undefined)delete process.env.ELEVENLABS_API_KEY;else process.env.ELEVENLABS_API_KEY=old; }
});
