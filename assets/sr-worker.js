// SPDX-License-Identifier: MIT
import {srRun,srTrain} from './sr.js';
self.onmessage=async({data})=>{
  try{
    const send=progress=>self.postMessage({progress});
    if(data.train)self.postMessage({model:await srTrain(data.train,send)});
    else self.postMessage({result:await srRun(data.file,data.method,data.model,v=>send(Math.round(v*100)+'%'))});
  }catch(e){self.postMessage({error:e.message})}
};
