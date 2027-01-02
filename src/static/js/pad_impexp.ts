// @ts-nocheck
'use strict';

/**
 * This code is mostly from the old Etherpad. Please help us to comment this code.
 * This helps other people to understand this code better and helps them to improve it.
 * TL;DR COMMENTS ON THIS FILE ARE HIGHLY APPRECIATED
 */

/**
 * Copyright 2009 Google Inc.
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 *      http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS-IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */

import html10n from './vendors/html10n';


const padimpexp = (() => {
  let pad;

  // The token the pad socket sends to prove that a request comes from an
  // Etherpad page (see static/js/socketio.ts and node/utils/socketOrigin.ts).
  // It is fetched from the same origin as the pad, so a page on another origin
  // cannot read it. Resolves to null when it cannot be fetched; the server then
  // falls back to its other origin checks.
  const padSocketToken = async (): Promise<string|null> => {
    if (pad == null || typeof pad.baseURL !== 'string') return null;
    try {
      // Required lazily, like pad.ts does, so this module keeps working when it
      // is loaded on its own.
      const {fetchPadSocketToken} = require('./socketio');
      const base = new URL(pad.baseURL, window.location);
      return await fetchPadSocketToken(new URL('pad-socket-token', base));
    } catch (_err) {
      return null;
    }
  };

  // /// import
  const addImportFrames = () => {
    $('#import .importframe').remove();
    const iframe = $('<iframe>')
        .css('display', 'none')
        .attr('name', 'importiframe')
        .addClass('importframe');
    $('#import').append(iframe);
  };

  const fileInputUpdated = () => {
    $('#importsubmitinput').addClass('throbbold');
    $('#importformfilediv').addClass('importformenabled');
    $('#importsubmitinput').prop('disabled', false);
    $('#importmessagefail').fadeOut('fast');
  };

  const insertFileAtCursor = (file: File) => {
    const {padeditor} = require('./pad_editor');
    if (!padeditor?.ace) {
      importErrorMessage('uploadFailed');
      return;
    }

    $('#importsubmitinput').attr({disabled: true}).val(html10n.get('pad.impexp.importing'));
    window.setTimeout(() => $('#importfileinput').attr({disabled: true}), 0);
    $('#importarrow').stop(true, true).hide();
    $('#importstatusball').show();

    const finish = () => {
      $('#importsubmitinput').prop('disabled', false).val(html10n.get('pad.impexp.importbutton'));
      window.setTimeout(() => $('#importfileinput').prop('disabled', false), 0);
      $('#importstatusball').hide();
    };

    const reader = new FileReader();
    reader.onload = (evt) => {
      let content = evt.target?.result;
      if (typeof content !== 'string') {
        finish();
        importErrorMessage('convertFailed');
        return;
      }

      if (file.name.toLowerCase().endsWith('.etherpad')) {
        try {
          const parsed = JSON.parse(content);
          if (parsed?.pad?.atext?.text) {
            content = parsed.pad.atext.text;
          }
        } catch (_e) {
          // Treat as raw text if not valid .etherpad JSON
        }
      }

      padeditor.ace.callWithAce((ace) => {
        const rep = ace.ace_getRep();
        const hasSelection = rep.selStart && rep.selEnd &&
          (rep.selStart[0] !== rep.selEnd[0] || rep.selStart[1] !== rep.selEnd[1]);

        let startPos = rep.selStart ? [rep.selStart[0], rep.selStart[1]] : [0, 0];
        let endPos = rep.selEnd ? [rep.selEnd[0], rep.selEnd[1]] : startPos;

        if (hasSelection) {
          const isForward = startPos[0] < endPos[0] ||
            (startPos[0] === endPos[0] && startPos[1] <= endPos[1]);
          if (!isForward) {
            [startPos, endPos] = [endPos, startPos];
          }
        } else {
          const lineText = rep.lines.atIndex(startPos[0])?.text || '';
          if (startPos[1] > 0 && lineText.substring(0, startPos[1]).trim().length > 0) {
            content = `\n${content}`;
          }
          if (startPos[1] < lineText.length && lineText.substring(startPos[1]).trim().length > 0 &&
              !content.endsWith('\n')) {
            content = `${content}\n`;
          }
        }

        ace.ace_replaceRange(startPos, endPos, content);
        ace.ace_focus();
      }, 'importAtCursor', true);

      $('#import_export').removeClass('popup-show');
      const fileInput = document.getElementById('importfileinput') as HTMLInputElement | null;
      if (fileInput) fileInput.value = '';
      finish();
      $('#importsubmitinput').prop('disabled', true);
    };

    reader.onerror = () => {
      finish();
      importErrorMessage('uploadFailed');
    };

    reader.readAsText(file, 'UTF-8');
  };

  const fileInputSubmit = function (e) {
    e.preventDefault();
    $('#importmessagefail').fadeOut('fast');
    if ($('#importinsertatcursor').is(':checked')) {
      const fileInput = document.getElementById('importfileinput') as HTMLInputElement | null;
      const file = fileInput?.files?.[0];
      if (!file) {
        importErrorMessage('uploadFailed');
        return;
      }
      insertFileAtCursor(file);
      return;
    }
    if (!window.confirm(html10n.get('pad.impexp.confirmimport'))) return;
    $('#importsubmitinput').attr({disabled: true}).val(html10n.get('pad.impexp.importing'));
    window.setTimeout(() => $('#importfileinput').attr({disabled: true}), 0);
    $('#importarrow').stop(true, true).hide();
    $('#importstatusball').show();
    (async () => {
      // Send the pad socket token along with the upload, so the server can tell
      // this request comes from an Etherpad page even when the browser sends no
      // Fetch Metadata and a reverse proxy rewrites Host.
      const headers: Record<string, string> = {};
      const token = await padSocketToken();
      if (token != null) headers['x-pad-socket-token'] = token;
      const {code, message, data: {directDatabaseAccess} = {}} = await $.ajax({
        url: `${window.location.href.split('?')[0].split('#')[0]}/import`,
        method: 'POST',
        data: new FormData(this),
        processData: false,
        contentType: false,
        dataType: 'json',
        timeout: 25000,
        headers,
      }).catch((err) => {
        if (err.responseJSON) return err.responseJSON;
        return {code: 2, message: 'Unknown import error'};
      });
      if (code !== 0) {
        importErrorMessage(message);
      } else {
        $('#import_export').removeClass('popup-show');
        if (directDatabaseAccess) window.location.reload();
      }
      $('#importsubmitinput').prop('disabled', false).val(html10n.get('pad.impexp.importbutton'));
      window.setTimeout(() => $('#importfileinput').prop('disabled', false), 0);
      $('#importstatusball').hide();
      addImportFrames();
    })();
  };

  const importErrorMessage = (status) => {
    const known = [
      'convertFailed',
      'uploadFailed',
      'padHasData',
      'maxFileSize',
      'permission',
    ];
    const msg = html10n.get(`pad.impexp.${known.indexOf(status) !== -1 ? status : 'copypaste'}`);

    const showError = (fade) => {
      const popup = $('#importmessagefail').empty()
          .append($('<strong>')
              .css('color', 'red')
              .text(`${html10n.get('pad.impexp.importfailed')}: `))
          .append(document.createTextNode(msg));
      popup[(fade ? 'fadeIn' : 'show')]();
    };

    if ($('#importexport .importmessage').is(':visible')) {
      $('#importmessagesuccess').fadeOut('fast');
      $('#importmessagefail').fadeOut('fast', () => showError(true));
    } else {
      showError();
    }
  };

  // /// export

  function cantExport() {
    let type = $(this);
    if (type.hasClass('exporthrefpdf')) {
      type = 'PDF';
    } else if (type.hasClass('exporthrefdoc')) {
      type = 'Microsoft Word';
    } else if (type.hasClass('exporthrefodt')) {
      type = 'OpenDocument';
    } else {
      type = 'this file';
    }
    alert(html10n.get('pad.impexp.exportdisabled', {type}));
    return false;
  }

  // The "no converter" notice is translated with a link in the middle of the
  // sentence. Only the words come from the translation: the link element and
  // its href come from the template, and everything else is inserted as text,
  // so markup in a locale string is never parsed into the page.
  const renderNoConverterMessage = () => {
    const container = document.getElementById('importmessagenoconverter');
    const linkTemplate =
        document.getElementById('importmessagenoconverter-link') as HTMLTemplateElement | null;
    if (container == null || linkTemplate == null) return;
    const templateLink = linkTemplate.content.querySelector('a');
    const translated = html10n.get('pad.importExport.noConverter.innerHTML');
    // DOMParser builds an inert document: nothing in it runs or loads.
    const parsed = new DOMParser().parseFromString(translated || '', 'text/html');
    const nodes: Node[] = [];
    for (const node of Array.from(parsed.body.childNodes)) {
      if (templateLink != null && node.nodeName === 'A') {
        const link = templateLink.cloneNode(false) as HTMLAnchorElement;
        link.textContent = node.textContent;
        nodes.push(link);
      } else {
        nodes.push(document.createTextNode(node.textContent || ''));
      }
    }
    container.replaceChildren(...nodes);
  };

  // ///
  const self = {
    init: (_pad) => {
      pad = _pad;

      // get /p/padname
      // if /p/ isn't available due to a rewrite we use the clientVars padId
      const padRootPath = /.*\/p\/[^/]+/.exec(document.location.pathname) || clientVars.padId;

      // i10l buttom import
      $('#importsubmitinput').val(html10n.get('pad.impexp.importbutton'));
      renderNoConverterMessage();
      html10n.bind('localized', () => {
        $('#importsubmitinput').val(html10n.get('pad.impexp.importbutton'));
        renderNoConverterMessage();
      });

      // build the export links
      $('#exporthtmla').attr('href', `${padRootPath}/export/html`);
      $('#exportetherpada').attr('href', `${padRootPath}/export/etherpad`);
      $('#exportplaina').attr('href', `${padRootPath}/export/txt`);

      // DOCX and PDF are always available — soffice when configured,
      // native pure-JS converters otherwise (issue #7538). ODT still
      // requires soffice. The 'withoutPDF' branch (Windows soffice
      // without PDF) is handled by the server-side cascade routing
      // PDF through native; the UI link stays.
      const wordFormat = clientVars.docxExport ? 'docx' : 'doc';
      $('#exportworda').attr('href', `${padRootPath}/export/${wordFormat}`);
      $('#exportpdfa').attr('href', `${padRootPath}/export/pdf`);
      if (clientVars.exportAvailable === 'no') {
        $('#exportopena').remove();
        $('#importmessagenoconverter').prop('hidden', false);
      } else {
        $('#exportopena').attr('href', `${padRootPath}/export/odt`);
      }

      addImportFrames();
      $('#importfileinput').on('change', fileInputUpdated);
      $('#importform').off('submit').on('submit', fileInputSubmit);
      $('.disabledexport').on('click', cantExport);
    },
    disable: () => {
      $('#impexp-disabled-clickcatcher').show();
      $('#import').css('opacity', 0.5);
      $('#impexp-export').css('opacity', 0.5);
    },
    enable: () => {
      $('#impexp-disabled-clickcatcher').hide();
      $('#import').css('opacity', 1);
      $('#impexp-export').css('opacity', 1);
    },
  };
  return self;
})();

exports.padimpexp = padimpexp;
