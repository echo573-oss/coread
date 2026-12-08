const EPUB_CHROME=/^(1UR057|Cover|封面|插图|导航|书名页|制作信息|Contents|[A-Z0-9]{3,10}(-\d+)?)$/;
const TOC=/^(#\s*)?目录$/;
const CHAPTER=/^(第[\d一二三四五六七八九十百千万]+[章节回部篇]|序章|序$|终章|后记|尾声|附录|解说)/;

// 完读按这个集合验证，而不是信任显示页码或由最后一页推算之前已读。
export function readableParagraphs(paragraphs) {
  let toc=false;
  return paragraphs.filter(({content})=>{
    const text=content.trim();
    if(EPUB_CHROME.test(text))return false;
    if(TOC.test(text)){toc=true;return false;}
    if(toc){if(CHAPTER.test(text)||!text)return false;toc=false;}
    return true;
  });
}
