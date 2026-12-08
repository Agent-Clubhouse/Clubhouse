import { build } from 'vite';
import { chromium } from 'playwright-core';
import fs from 'node:fs/promises';
import os from 'node:os';
import { execFileSync } from 'node:child_process';
const root=process.cwd(), out=process.argv[2], mode=process.argv[3] || 'connecting';
await fs.mkdir(out,{recursive:true});
const V=root+'/src/renderer/features/dispatcher/voice';
const entry=mode==='group' ? `import {createGroupStudy} from '${V}/indicator-v2/group/GroupCosmicPrototype'; window.makeGroup=createGroupStudy; window.draw=createGroupStudy(Number(new URLSearchParams(location.search).get('count')||4));` : `import {sceneForV2,drawFrameV2} from '${V}/indicator-v2/CosmicIndicatorV2'; import {createClock,stepClock} from '${V}/indicator/indicator-state'; const reduced=new URLSearchParams(location.search).get('reduced')==='1'; let c=createClock('connecting', reduced); const scene=sceneForV2(1200,760,1); window.draw=(ctx,t)=>{const p={state:t<6?'connecting':'listen',muted:false,level:0,reducedMotion:reduced,picture:null,fallbackColor:'#87c9ff',initials:'AT'};c=stepClock(c,t*1000,p);ctx.fillStyle='#0b1724';ctx.fillRect(0,0,1200,760);drawFrameV2(ctx,scene,c,p,null,null);};`;
const entryFile=out+'/entry.ts'; await fs.writeFile(entryFile,entry);
const result=await build({configFile:false,logLevel:'error',build:{write:false,lib:{entry:entryFile,name:'CosmicStudy',formats:['iife']},minify:false}});
const bundle=(Array.isArray(result)?result[0]:result).output.find(x=>x.type==='chunk').code;
const browser=await chromium.launch({headless:true,executablePath:os.homedir()+'/Library/Caches/ms-playwright/chromium-1248/chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing'});
const page=await browser.newPage({viewport:{width:1200,height:760},deviceScaleFactor:1});
await page.setContent('<style>body{margin:0;background:#0b1724}canvas{display:block}</style><canvas width="1200" height="760"></canvas>');
await page.addScriptTag({content:bundle});
const frames=out+'/frames-'+mode;await fs.mkdir(frames,{recursive:true});
for(let i=0;i<=240;i++) { await page.evaluate(t=>window.draw(document.querySelector('canvas').getContext('2d'),t),i/30); if(i===105) await page.screenshot({path:out+'/'+mode+'-poster.png'}); await page.screenshot({path:frames+'/'+String(i).padStart(4,'0')+'.png'}); }
if (mode === 'group') {
  for (const count of [2, 3]) {
    await page.evaluate(n => { window.draw = window.makeGroup(n); }, count);
    for (let i = 0; i <= 150; i++) await page.evaluate(t => window.draw(document.querySelector('canvas').getContext('2d'), t), i / 30);
    await page.screenshot({path:out+'/group-'+count+'-poster.png'});
  }
}
await browser.close();
execFileSync(os.homedir()+'/Library/Caches/ms-playwright/ffmpeg-1013/ffmpeg-mac',['-y','-framerate','30','-i',frames+'/%04d.png','-c:v','libvpx-vp9','-pix_fmt','yuv420p',out+'/'+mode+'.webm'],{stdio:'ignore'});
const sha=execFileSync('git',['rev-parse','HEAD'],{encoding:'utf8'}).trim();await fs.writeFile(out+'/'+mode+'-head.txt',sha+'\n');
