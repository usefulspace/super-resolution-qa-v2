// Sampling cutoff is a positive integer in source pixels.
export function parseCutoff(value){
 const raw=String(value).trim(),number=Number(raw);
 if(!/^\d+$/.test(raw)||!Number.isSafeInteger(number)||number<1)throw Error('Sampling cutoff must be a positive whole number (pixels).');
 return number;
}
