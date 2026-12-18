export function allowedOrigin(value,primary,hosted){
 return value===primary || (hosted && value==='https://socials.maddsofficial.com');
}
