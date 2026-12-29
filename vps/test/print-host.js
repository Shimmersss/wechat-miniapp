const assert=require('node:assert/strict');
const sharp=require('sharp');

// 微信宿主适配，仅检查页面状态、文件创建、打开与清理。打印坐标由独立的排版测试核对。
async function host() {
  const files=new Map(),opened=[];
  const jpeg=await sharp({create:{width:720,height:480,channels:3,background:'white'}}).jpeg().toBuffer();
  const platform={
    env:{USER_DATA_PATH:'wxfile://usr'},
    createOffscreenCanvas:()=>({
      getContext:()=>({fillRect(){},fillText(){},measureText(value){return {width:String(value).length*14};}}),
      toDataURL:type=>type==='image/jpeg'?'data:image/jpeg;base64,'+jpeg.toString('base64'):'data:image/png;base64,cGljdHVyZQ=='
    }),
    base64ToArrayBuffer:data=>Uint8Array.from(Buffer.from(data,'base64')).buffer,
    getFileSystemManager:()=>({
      writeFile({filePath,data,success}) {files.set(filePath,Buffer.from(data));success();},
      unlink({filePath}) {files.delete(filePath);}
    }),
    openDocument({filePath,showMenu,fileType,success}){
      assert.equal(showMenu,true);
      assert.equal(fileType,'pdf');
      opened.push(files.get(filePath).toString('latin1'));
      success();
    }
  };
  return {files,opened,platform};
}

module.exports={host};
