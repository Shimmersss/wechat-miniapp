const { patterns } = require('./inventory/vendor/jsbarcode-code128');

function dotSize(dpi = 203) {
  if (![203,300].includes(dpi)) throw new Error('请选择 203 或 300 DPI');
  return 25.4 / dpi;
}

/** Code 128：纯数字用 C 集（奇数位最后一位切 B 集），其余用 B 集。 */
function code128(value) {
  const text = String(value);
  if (!/^[\x20-\x7e]{1,48}$/.test(text)) throw new Error('条形码内容无效');
  let symbols;
  if (/^\d{2,}$/.test(text)) {
    const even = text.length - text.length % 2;
    symbols = [105, ...text.slice(0, even).match(/\d{2}/g).map(Number)];
    if (even < text.length) symbols.push(100, text.charCodeAt(even) - 32);
  } else {
    symbols = [104, ...Array.from(text, char => char.charCodeAt(0) - 32)];
  }
  const checksum = symbols.reduce((sum, symbol, i) => sum + symbol * (i || 1), 0) % 103;
  const bits = [...symbols, checksum, 106].map(symbol => String(patterns[symbol])).join('');
  const bars = Array.from(bits.matchAll(/1+/g), match => [match.index, match[0].length]);
  return { bars, modules: bits.length };
}


/** 条码只用整数个打印点。纸边留 10 个模块静区，黑条限制在打印头有效范围内。 */
function placeBarcode(code,top,height,dpi,width,margin=0) {
  const dot=dotSize(dpi);
  const paperDots=Math.floor(width/dot);
  for (let dots=4;dots>=1;dots--) {
    const length=code.modules*dots;
    const start=Math.round((width/dot-length)/2);
    const edge=Math.max(10*dots,Math.ceil(margin/dot));
    if (start>=edge && start+length<=paperDots-edge)
      return {...code,dots,dpi,x:start*dot,y:top,h:height};
  }
  throw Error('条形码超出可打印宽度');
}

function paintBarcode(ctx,barcode,px) {
  const mod=barcode.dots*dotSize(barcode.dpi);
  ctx.fillStyle='#000';
  for (const [x,w] of barcode.bars) {
    const left=Math.round((barcode.x+x*mod)*px);
    const right=Math.round((barcode.x+(x+w)*mod)*px);
    ctx.fillRect(left,barcode.y*px,right-left,barcode.h*px);
  }
}
function barcodeOverlay(barcode,height) {
  if (!barcode) return '';
  const pt=mm=>(mm*72/25.4).toFixed(5);
  const mod=barcode.dots*dotSize(barcode.dpi);
  // 无抗锯齿驱动也可能对接触边界的整列涂黑，左右退入 0.02 个点，保留单点白缝。
  const inset=dotSize(barcode.dpi)*0.02;
  const bottom=height-barcode.y-barcode.h;
  return '0 g\n'+barcode.bars.map(([x,w])=>
    [pt(barcode.x+x*mod+inset),pt(bottom),pt(w*mod-inset*2),pt(barcode.h),'re'].join(' ')).join('\n')+'\nf\n';
}

module.exports={dotSize,code128,placeBarcode,paintBarcode,barcodeOverlay};
