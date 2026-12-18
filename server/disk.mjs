import {open} from 'node:fs/promises';
export async function diskFile(path,name){
 const handle=await open(path,'r'),{size}=await handle.stat();
 return {name,size,close:()=>handle.close(),slice(start,end){
    if(!Number.isSafeInteger(start)||!Number.isSafeInteger(end)||start<0||start>end||end>size||end-start>268435456)throw Error('Invalid TIFF extent');
    return {async arrayBuffer(){
      const buffer=new Uint8Array(end-start);
      for(let pos=0;pos<buffer.length;){
        const {bytesRead}=await handle.read(buffer,pos,buffer.length-pos,start+pos);
        if(!bytesRead)throw Error('Unexpected end of file');
        pos+=bytesRead;
      }
      return buffer.buffer;
    }};
 }};
}
