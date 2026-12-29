const media = require('../../../utils/media');

const references = photos => photos.map(p => ({fileId:p.fileId}));
const photos = {
  async onAddPhoto() {
    if (!this.idle()) return;
    const list = this.data.photos;
    if (list.length >= 9) return;
    this.setData({uploading:true,error:''});
    try {
      const added = await media.pickAndUpload({count:9-list.length,scope:'internal',purpose:this.data.id?'loan_return':'loan_handover'});
      if (!this.disposed && this.__authOk) this.setData({photos:list.concat(added)});
    } catch (error) {
      if (this.alive() && !String(error.errMsg).includes('cancel')) this.setData({error:error.message || '图片上传失败，请重试'});
    } finally {
      if (!this.disposed && this.__authOk) {
        this.setData({uploading:false});
        this.protect();
      }
    }
  },
  onPhoto(e) {
    const photos = this.data.photos;
    const urls = photos.map(x=>x.url).filter(Boolean);
    const current = photos[e.currentTarget.dataset.index]?.url;
    if (current && this.idle()) wx.previewImage({urls,current});
  },
  onRemovePhoto(e) {
    if (!this.idle()) return;
    this.setData({photos:this.data.photos.filter((_,i)=>i!==Number(e.currentTarget.dataset.index))});
    this.protect();
  }
};
module.exports = { photos, references };
