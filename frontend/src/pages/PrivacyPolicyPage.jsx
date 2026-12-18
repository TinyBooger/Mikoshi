import React from 'react';

export default function PrivacyPolicyPage() {

  return (
    <div style={{
      position: 'fixed',
      top: 0,
      left: 0,
      right: 0,
      bottom: 0,
      overflow: 'auto',
      WebkitOverflowScrolling: 'touch',
    }}>
      <div style={{ minHeight: '100%', backgroundColor: '#f8f9fa', padding: '2rem' }}>
      <div className="container" style={{ maxWidth: 800 }}>
        <div style={{ backgroundColor: 'white', padding: '3rem', borderRadius: '8px', boxShadow: '0 2px 8px rgba(0,0,0,0.1)' }}>
          <h1 className="mb-4">语伴岛 隐私政策</h1>
          <p className="text-muted mb-4">最后更新: 2025-11-17</p>

          <section className="mb-4">
            <h2 className="h4 mb-3">引言</h2>
            <p>本网站运营者深知个人信息对您的重要性，并会尽全力保护您的个人信息安全可靠。本政策旨在向您说明，在您使用我们运营的【语伴岛】时，我们如何收集、使用、存储、共享和保护您的个人信息，以及您所享有的相关权利。</p>
          </section>

            <section className="mb-4">
              <h2 className="h4 mb-3">一、我们收集的信息</h2>
              <p>为实现本网站的基本聊天功能和安全运维，我们会收集以下信息：</p>
              <p><strong>您主动提供的信息：</strong>您在注册账户时提供的用户名、电子邮箱地址等。</p>
              <p><strong>在使用服务中产生的信息：</strong>这是本政策核心保护的内容。</p>
              <ul>
                <li><strong>聊天交互数据：</strong>您与AI对话时输入的所有提示词（Prompts）以及AI生成的所有回复内容。</li>
                <li><strong>设备与日志信息：</strong>当您使用本服务时，我们会自动收集您浏览器或移动设备提供的技术信息，包括但不限于IP地址、浏览器类型、访问日期和时间。</li>
              </ul>
            </section>

            <section className="mb-4">
              <h2 className="h4 mb-3">二、我们如何使用这些信息</h2>
              <p>我们仅会出于以下合法、正当的目的，使用您的个人信息：</p>
              <ul>
                <li><strong>核心功能服务：</strong>用于为您提供和维持AI对话服务，这是实现服务所必需的。</li>
                <li><strong>服务改进与优化：</strong>通过分析（通常是脱敏和聚合后的）聊天数据，以改进和训练我们的AI模型，提升服务质量。</li>
                <li><strong>安全与合规：</strong>用于检测、防范和应对可能的安全问题，如欺诈、网络攻击，以及识别和防止违反我们用户协议的行为。</li>
              </ul>
            </section>

            <section className="mb-4">
              <h2 className="h4 mb-3">三、我们如何共享、转让信息</h2>
              <p>我们郑重承诺：</p>
              <p>我们不会将您的个人信息出售给任何第三方。</p>
              <p>我们不会与任何第三方共享您的个人信息，除非在以下情况下：</p>
              <p>（1）获得您的明确授权；</p>
              <p>（2）根据法律法规、法律程序或政府强制要求；</p>
              <p>（3）为保护我们、我们的用户或公众的权益免遭侵害所必需。</p>
            </section>

            <section className="mb-4">
              <h2 className="h4 mb-3">四、我们如何保护信息</h2>
              <p>我们将采取合理可行的安全措施（如加密技术），保护您的信息不被未经授权的访问、公开披露、使用、修改、损坏或丢失。但由于互联网技术的局限性，我们无法对"绝对安全"做出百分之百的承诺。</p>
            </section>

            <section className="mb-4">
              <h2 className="h4 mb-3">五、信息的存储与保留</h2>
              <p><strong>存储地点：</strong>我们将在中华人民共和国境内运营收集的个人信息。</p>
              <p><strong>保留期限：</strong>我们仅在为实现本政策所述目的所必需的期间内保留您的个人信息。若您主动注销账户，我们将在合理期限内删除或匿名化处理您的个人信息。出于技术原因，服务器备份中的数据可能不会立即删除，但我们保证其不会被用于任何其他用途。</p>
            </section>

            <section className="mb-4">
              <h2 className="h4 mb-3">六、您的权利</h2>
              <p>您有权：</p>
              <ul>
                <li>访问、更正或删除您的个人信息。</li>
                <li>改变您授权同意的范围（但撤回授权可能导致您无法继续使用相应服务）。</li>
                <li>注销您的账户。</li>
              </ul>
              <p>如需行使上述权利，请通过设置页面联系我们。</p>
            </section>

            <section className="mb-4">
              <h2 className="h4 mb-3">七、未成年人保护</h2>
              <p>我们鼓励父母或监护人指导未满十八岁的未成年人使用我们的服务。如果您是未成年人，请务必在父母或监护人的指导下阅读本政策，并在征得他们同意后使用我们的服务。</p>
            </section>

            <section className="mb-4">
              <h2 className="h4 mb-3">八、政策的更新</h2>
              <p>我们可能会适时更新本政策。更新后，我们会在本页面发布新的隐私政策，并自发布之日起生效。</p>
            </section>

            <section className="mb-4">
              <h2 className="h4 mb-3">九、联系我们</h2>
              <p>如果您对本政策或您的个人信息有任何疑问、意见或建议，请通过设置页面与我们联系。</p>
            </section>
        </div>
      </div>
    </div>
    </div>
  );
}
