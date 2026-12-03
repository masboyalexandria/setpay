import { createPublicClient, createWalletClient, http, parseEther, formatEther, formatUnits, encodeFunctionData } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { sepolia } from 'viem/chains';
import { readFileSync, writeFileSync, existsSync } from 'fs';

const API = 'https://trade-api.gateway.uniswap.org/v1';
const apiKey = readFileSync(`${process.env.HOME}/workspace/ethglobal-agentic-markets/uniswap-api-key.txt`,'utf8').trim();
const headers = { 'x-api-key': apiKey, 'Content-Type':'application/json', 'Accept':'application/json', 'x-universal-router-version':'2.1.2', 'X-Agent-Info':'SetPayAgent/0.1.0 (ETHGlobal Agentic Markets; AI agent)' };
const rpc='https://ethereum-sepolia-rpc.publicnode.com';
const pub = createPublicClient({chain:sepolia, transport:http(rpc)});
const pk = readFileSync(`${process.env.HOME}/workspace/frantic-and-agents/ethglobal-agent-sepolia-key.txt`,'utf8').trim();
const account = privateKeyToAccount(pk);
const wallet = createWalletClient({account, chain:sepolia, transport:http(rpc)});
const WETH='0xfFf9976782d46CC05630D1f6eBAb18b2324d6B14', USDC='0x94a9D9AC8a22534E3FaCa9F4e7F2E2cf85d5E4C8';
const erc20=[{name:'balanceOf',type:'function',stateMutability:'view',inputs:[{type:'address'}],outputs:[{type:'uint256'}]},{name:'deposit',type:'function',stateMutability:'payable',inputs:[],outputs:[]}];
const log={agent:account.address};
console.log('agent', account.address, 'ETH', formatEther(await pub.getBalance({address:account.address})));

// 0. WRAP spike: quote native ETH -> WETH
async function api(path, body){
  const t0=Date.now();
  const res = await fetch(API+path,{method:'POST',headers,body:JSON.stringify(body)});
  const text = await res.text();
  let json; try{json=JSON.parse(text)}catch{json={raw:text.slice(0,300)}}
  console.log(path,'status',res.status,'ms',Date.now()-t0,'keys',Object.keys(json));
  return {status:res.status,json};
}
const wrapQuote = await api('/quote',{type:'EXACT_INPUT',amount:'20000000000000',tokenInChainId:11155111,tokenOutChainId:11155111,tokenIn:'0x0000000000000000000000000000000000000000',tokenOut:WETH,swapper:account.address,slippageTolerance:0.5});
console.log('WRAP quote routing', wrapQuote.json.routing, 'errorCode', wrapQuote.json.errorCode);
log.wrapQuote={status:wrapQuote.status,routing:wrapQuote.json.routing,errorCode:wrapQuote.json.errorCode};

// 1. Wrap via WETH.deposit (fallback path, deterministic)
let wethBal = await pub.readContract({address:WETH,abi:erc20,functionName:'balanceOf',args:[account.address]});
console.log('WETH before', formatEther(wethBal));
if (wethBal < parseEther('0.00002')) {
  const h = await wallet.writeContract({address:WETH,abi:erc20,functionName:'deposit',value:parseEther('0.00002')});
  console.log('wrap tx', h); log.wrapTx=h;
  const r = await pub.waitForTransactionReceipt({hash:h}); console.log('wrap status', r.status);
}
wethBal = await pub.readContract({address:WETH,abi:erc20,functionName:'balanceOf',args:[account.address]});
console.log('WETH after', formatEther(wethBal));

// 2. check_approval
const amountIn = '10000000000000'; // 0.00001 WETH
const ca = await api('/check_approval',{token:WETH,amount:amountIn,walletAddress:account.address,chainId:11155111});
console.log('check_approval body', JSON.stringify(ca.json).slice(0,600));
log.checkApproval={status:ca.status, hasApproval: !!ca.json.approval};
if (ca.json.approval) {
  const a=ca.json.approval;
  console.log('approval to', a.to, 'value', a.value);
  const h = await wallet.sendTransaction({to:a.to, data:a.data, value:BigInt(a.value||0)});
  console.log('approval tx', h); log.approvalTx=h;
  const r = await pub.waitForTransactionReceipt({hash:h}); console.log('approval status', r.status);
}
if (ca.json.cancel) {
  const a=ca.json.cancel; console.log('cancel approval present');
  const h = await wallet.sendTransaction({to:a.to, data:a.data, value:BigInt(a.value||0)});
  console.log('cancel tx', h); await pub.waitForTransactionReceipt({hash:h});
}

// 3. quote WETH->USDC
const q = await api('/quote',{type:'EXACT_INPUT',amount:amountIn,tokenInChainId:11155111,tokenOutChainId:11155111,tokenIn:WETH,tokenOut:USDC,swapper:account.address,slippageTolerance:0.5});
console.log('quote routing', q.json.routing, 'errorCode', q.json.errorCode);
if (q.json.quote) {
  console.log('quote keys', Object.keys(q.json.quote));
  console.log('amountOut', q.json.quote.output?.amount, 'priceImpact', q.json.quote.priceImpact, 'gasFee', q.json.quote.gasFee);
  console.log('permitData present', !!q.json.permitData, q.json.permitData?Object.keys(q.json.permitData):'');
}
log.quote={status:q.status,routing:q.json.routing,amountOut:q.json.quote?.output?.amount,priceImpact:q.json.quote?.priceImpact};
if (q.json.routing!=='CLASSIC') { console.log('ROUTING NOT CLASSIC - stop'); writeFileSync('/tmp/spike-log.json',JSON.stringify(log,null,2)); process.exit(2); }

// 4. sign permit if needed
let signature;
if (q.json.permitData) {
  const pd = q.json.permitData;
  console.log('permitData domain', JSON.stringify(pd.domain).slice(0,300));
  const primaryType = pd.primaryType || (pd.types.PermitSingle ? 'PermitSingle' : Object.keys(pd.types).find(k=>k!=='EIP712Domain'));
  const conv=(v)=>{ if(Array.isArray(v)) return v.map(conv); if(v&&typeof v==='object'){const o={};for(const[k,val]of Object.entries(v))o[k]=conv(val);return o;} if(typeof v==='string'&&/^\d+$/.test(v)) return BigInt(v); return v; };
  console.log('primaryType', primaryType, 'values', JSON.stringify(pd.values).slice(0,400));
  signature = await account.signTypedData({domain:pd.domain, types:pd.types, primaryType, message:conv(pd.values)});
  console.log('permit signed, len', signature.length);
}

// 5. swap
const swapBody={quote:q.json.quote};
if (signature && q.json.permitData){ swapBody.signature=signature; swapBody.permitData=q.json.permitData; }
const sw = await api('/swap',swapBody);
console.log('swap body keys', Object.keys(sw.json), JSON.stringify(sw.json).slice(0,500));
const tx = sw.json.swap || sw.json.transaction || sw.json;
if (!tx?.data) { console.log('NO SWAP DATA'); writeFileSync('/tmp/spike-log.json',JSON.stringify(log,null,2)); process.exit(3); }
console.log('swap to', tx.to, 'value', tx.value, 'data len', tx.data.length);
// simulate eth_call
try { await pub.call({account:account.address,to:tx.to,data:tx.data,value:BigInt(tx.value||0)}); console.log('simulation OK'); }
catch(e){ console.log('simulation FAILED', e.message.slice(0,400)); }
const usdcBefore = await pub.readContract({address:USDC,abi:erc20,functionName:'balanceOf',args:[account.address]});
const h = await wallet.sendTransaction({to:tx.to,data:tx.data,value:BigInt(tx.value||0)});
console.log('SWAP TX', h); log.swapTx=h;
const r = await pub.waitForTransactionReceipt({hash:h}); console.log('swap status', r.status, 'block', r.blockNumber.toString(), 'gasUsed', r.gasUsed.toString());
const usdcAfter = await pub.readContract({address:USDC,abi:erc20,functionName:'balanceOf',args:[account.address]});
console.log('USDC agent before', formatUnits(usdcBefore,6), 'after', formatUnits(usdcAfter,6));
log.usdcReceived = formatUnits(usdcAfter-usdcBefore,6);
writeFileSync('/tmp/spike-log.json',JSON.stringify(log,null,2));
console.log('SPIKE DONE', JSON.stringify(log));
