// Open LLMPool as a proper app window (no browser tabs/address bar)
// using Chrome/Edge/Chromium/Brave --app mode; fall back to default browser.
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

export function appCandidates(platform=process.platform, env=process.env){
  if(platform==='win32'){
    const pf=env.ProgramFiles||'C:\\Program Files', pf86=env['ProgramFiles(x86)']||'C:\\Program Files (x86)', la=env.LOCALAPPDATA||'';
    return [join(pf,'Google\\Chrome\\Application\\chrome.exe'),join(pf86,'Google\\Chrome\\Application\\chrome.exe'),
      join(la,'Google\\Chrome\\Application\\chrome.exe'),join(pf86,'Microsoft\\Edge\\Application\\msedge.exe'),
      join(pf,'Microsoft\\Edge\\Application\\msedge.exe'),join(pf,'BraveSoftware\\Brave-Browser\\Application\\brave.exe')];
  }
  if(platform==='darwin') return ['/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
    '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser',
    '/Applications/Chromium.app/Contents/MacOS/Chromium'];
  return ['google-chrome','google-chrome-stable','chromium','chromium-browser','microsoft-edge','brave-browser'];
}
function onPath(cmd){try{return spawnSync(process.platform==='win32'?'where':'which',[cmd],{stdio:'ignore'}).status===0}catch{return false}}
export function findAppBrowser(){
  for(const c of appCandidates()){ if(c.includes('/')||c.includes('\\')){ if(existsSync(c)) return c; } else if(onPath(c)) return c; }
  return null;
}
export function openAppWindow(url){
  if(process.env.LLMPOOL_BROWSER==='1') return openDefault(url);
  const exe=findAppBrowser(); if(!exe) return openDefault(url);
  const profile=join(homedir(),'.llmpool','app-profile'); try{mkdirSync(profile,{recursive:true})}catch{}
  const args=[`--app=${url}`,'--window-size=1180,820',`--user-data-dir=${profile}`,'--no-first-run','--disable-extensions'];
  try{const ch=spawn(exe,args,{detached:true,stdio:'ignore'});ch.on('error',()=>openDefault(url));ch.unref();return 'app-window'}catch{return openDefault(url)}
}
function openDefault(url){
  const [cmd,args]=process.platform==='win32'?['cmd',['/c','start','',url]]:process.platform==='darwin'?['open',[url]]:['xdg-open',[url]];
  try{const ch=spawn(cmd,args,{detached:true,stdio:'ignore'});ch.on('error',()=>{});ch.unref()}catch{}
  return 'browser';
}
