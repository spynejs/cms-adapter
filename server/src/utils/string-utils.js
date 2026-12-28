const R = require('ramda');


class StringUtils{


  constructor() {



  }



  static setObjectToString(val){
    return typeof val === 'string' ? val : JSON.stringify(val);
  }

  /**
   * Serializes data for a file that already exists, keeping that file's
   * layout: if the file was indented, the new text is indented by the same
   * unit (JSON.stringify's layout, one property per line), and a final line
   * break is kept if the file had one. A one-line file stays one line. A
   * string is returned as it is: its sender has already laid it out.
   */
  static setObjectToStringLikeSource(val, sourceStr){
    if (typeof val === 'string'){
      return val;
    }
    if (typeof sourceStr !== 'string'){
      return JSON.stringify(val);
    }
    const indentMatch = sourceStr.match(/^\s*[\[{]\r?\n([ \t]+)\S/);
    const indent = indentMatch !== null ? indentMatch[1] : undefined;
    const finalBreak = /\r?\n$/.test(sourceStr) ? '\n' : '';
    return JSON.stringify(val, null, indent) + finalBreak;
  }

  static setStringToObject(val){
    typeof val   === 'object' ? val   : JSON.parse(val);

  }

  static conformTrailingSlash(path){
    const lastChar = String(path).substr(-1); // Selects the last character
    if (lastChar !== '/') {         // If the last character is not a slash
      path = path + '/';            // Append a slash to it.
    }
    return path;
  }




  static getDateString() {
    const date = new Date();
    const year = date.getFullYear();
    const month = `${date.getMonth() + 1}`.padStart(2, '0');
    const day =`${date.getDate()}`.padStart(2, '0');
    const hours =`${date.getHours()}`.padStart(2, '0');
    const mins =`${date.getMinutes()}`.padStart(2, '0');
    return `${month}-${day}-${year}-${hours}${mins}`
  }



}

module.exports = {StringUtils}
